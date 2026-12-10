"use strict";

const {
    HARDWARE_FEATURES,
    DEFAULT_SAMPLING_LIMITS,
    backendError,
    normalizeEndpoint,
    normalizeSamplingLimits
} = require("./contract");

const DEFAULT_PRIMARY_BACKEND_ID = "openocd";

// Features without a standalone facet (e.g. paused DAP reads) require an explicit capability.
const OPERATIONS = {
    sampling: ["sampling", "prepareOptions", "createSession"],
    flash: ["flash", "download"],
    flashVerify: ["flash", "download"],
    debug: ["debug", "createServer"],
    attachDebug: ["debug", "createServer"],
    rtt: ["rtt", "createTransport"],
    chipInfo: ["chipInfo", "read"],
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
        action: raw?.action || null
    };
}

class BackendRouter {
    /**
     * @param {{
     *   registry: any,
     *   getConfig?: () => any,
     *   defaultBackendId?: string,
     *   isBusy?: () => boolean,
     *   getActiveOperations?: () => string[],
     *   onGenerationChanged?: (generation: number, info: { previous: string, requested: string }) => void,
     *   t?: (key: string, params?: Record<string, any>) => string
     * }} options
     */
    constructor(options) {
        this.registry = options.registry;
        this.getConfig = options.getConfig || (() => ({ get: (_key, fallback) => fallback }));
        this.defaultBackendId = options.defaultBackendId || DEFAULT_PRIMARY_BACKEND_ID;
        this.isBusy = options.isBusy || (() => false);
        this.getActiveOperations = options.getActiveOperations || (() => []);
        this.onGenerationChanged = options.onGenerationChanged || (() => {});
        this.t = options.t || ((key) => key);
        this.requestedBackendId = this._readRequestedBackendId();
        this.activeBackendId = this.requestedBackendId;
        this.generation = 0;
    }

    _readRequestedBackendId() {
        const config = this.getConfig();
        const value =
            typeof config?.get === "function"
                ? config.get("backend", this.defaultBackendId)
                : config?.backend || this.defaultBackendId;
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

    /**
     * @param {Record<string, any>} [context]
     */
    samplingLimits(context = {}) {
        const primary = this.activeBackend();
        const base = normalizeSamplingLimits(primary.facets.sampling?.limits?.(context));
        const activeOps = new Set(context.activeOperations || this.getActiveOperations());
        const overlays = this.registry
            .listByActivationMode("auto-overlay")
            .filter((backend) => backend.facets.sampling && this._isOverlayCompatible(backend, activeOps));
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
                transportKinds: [...entry.transportKinds]
            })),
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
            const id =
                context.session.options?.backendId ||
                context.session.backendId ||
                context.session.options?.backend ||
                context.session.options?.samplingBackend ||
                this.activeBackend().id;
            const backend = this.getBackend(id);
            if (!backend) throw backendError("BACKEND_NOT_FOUND", `Session backend ${id} is not registered`);
            route = { backend, facet: backend.facets.rtt };
        } else {
            route = spec ? this.resolveFacet(spec[0], context) : { backend: this.activeBackend(), facet: null };
        }
        const { backend, facet } = route;
        if (!declarations.has(backend)) declarations.set(backend, backend.resolveCapabilities?.(context) || {});
        const raw = declarations.get(backend)[feature];
        let supported = spec ? spec.slice(1).every((method) => typeof facet?.[method] === "function") : !!raw;
        // Agent flash only supports the built-in executors that verify an authorized ELF snapshot.
        if (
            (feature === "flashVerify" || (feature === "flash" && context.agent)) &&
            !["openocd", "probe-rs"].includes(backend.id)
        )
            supported = false;
        if (
            feature === "targetControl" &&
            backend.id !== "openocd" &&
            typeof backend.connectionIdentity !== "function" &&
            typeof backend.facets.discovery?.prepareConnection !== "function"
        )
            supported = false;
        const capability = normalizeCapabilityEntry(raw, backend.id, HARDWARE_FEATURES.includes(feature) && supported);
        return { ...route, generation: this.generation, capability };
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
        if (this.requireOperation(feature, context).backend !== operation.backend)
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
                        (facetName !== "sampling" ||
                            !activeOps.has("rtt") ||
                            typeof backend.facets.rtt?.createTransport === "function") &&
                        this._isOverlayCompatible(backend, activeOps)
                );
            let best = null;
            for (const overlay of overlays) {
                const match =
                    typeof overlay.match === "function"
                        ? overlay.match(facetName, operationContext, primary)
                        : typeof overlay.facets[facetName].canHandle === "function"
                          ? overlay.facets[facetName].canHandle(operationContext, primary)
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
     */
    isFallbackSamplingError(backendId, error) {
        const backend = this.registry.get(backendId);
        if (!backend || backend.activationMode !== "auto-overlay") return false;
        const checker = backend.facets.sampling?.isFallbackError;
        if (typeof checker === "function") return checker(error) === true;
        const codes = backend.facets.sampling?.fallbackErrorCodes;
        return Array.isArray(codes) && !!error?.code && codes.includes(error.code);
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
     * Collects normalized non-USB / wireless / network / serial endpoints discovered by registered backends.
     * @param {Record<string, any>} [context]
     */
    async discoverEndpoints(context = {}) {
        const endpoints = [];
        for (const backend of this.registry.listWithFacet("discovery")) {
            const discover = backend.facets.discovery.discoverEndpoints;
            if (typeof discover !== "function") continue;
            const found = await discover(context).catch(() => []);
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

module.exports = { BackendRouter, DEFAULT_PRIMARY_BACKEND_ID, DEFAULT_SAMPLING_LIMITS };
