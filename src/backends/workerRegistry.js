"use strict";

const { DEFAULT_SESSION_POLICY, backendError, normalizeSessionPolicy } = require("./contract");

/** @type {Map<string, (options: any, handlers: any) => any>} */
const factories = new Map();
/** @type {Map<string, Record<string, any>>} */
const factoryDefaults = new Map();

const DEFAULT_WORKER_POLICY = DEFAULT_SESSION_POLICY;

/**
 * Registers a Worker-side sampling session factory by backendId.
 * Factories must not depend on VS Code host APIs because they run inside samplingWorker.js.
 * @param {string} backendId
 * @param {(options: any, handlers: any) => any} factory
 * @param {{ initialCapabilities?: Record<string, any> | null, sessionPolicy?: Record<string, any> }} [defaults]
 */
function registerWorkerSessionFactory(backendId, factory, defaults = {}) {
    if (typeof backendId !== "string" || !backendId)
        throw backendError("BACKEND_INVALID", "Worker session factory requires a non-empty backendId");
    if (typeof factory !== "function")
        throw backendError("BACKEND_INVALID", `Worker session factory for ${backendId} must be a function`);
    factories.set(backendId, factory);
    const policy = normalizeSessionPolicy(defaults?.sessionPolicy);
    factoryDefaults.set(
        backendId,
        Object.freeze({
            initialCapabilities: defaults?.initialCapabilities ? { ...defaults.initialCapabilities } : null,
            sessionPolicy: policy
        })
    );
}

/**
 * @param {string} backendId
 */
function unregisterWorkerSessionFactory(backendId) {
    factoryDefaults.delete(backendId);
    return factories.delete(backendId);
}

/**
 * Returns registered host-side session defaults (initial capabilities & lifecycle policy) for a worker backend.
 * @param {string} backendId
 */
function getWorkerSessionDefaults(backendId) {
    return (
        factoryDefaults.get(backendId) || {
            initialCapabilities: null,
            sessionPolicy: DEFAULT_WORKER_POLICY
        }
    );
}

/**
 * @param {string} backendId
 */
function hasWorkerSessionFactory(backendId) {
    return factories.has(backendId);
}

/**
 * @param {string} backendId
 */
function getWorkerSessionFactory(backendId) {
    return factories.get(backendId) || null;
}

/**
 * Resolves the Worker session factory identifier carried by Worker options.
 * Prefers an explicit adapter-selected `workerFactoryId` over the business `backendId`,
 * while retaining legacy `samplingBackend` / `backend` compatibility fields.
 * @param {Record<string, any>} [options]
 */
function resolveWorkerBackendId(options = {}) {
    if (
        options?.workerFactoryId !== undefined &&
        options?.workerFactoryId !== null &&
        options?.workerFactoryId !== ""
    ) {
        const explicit = String(options.workerFactoryId).trim();
        if (!explicit) throw backendError("BACKEND_INVALID", "Invalid workerFactoryId");
        return explicit;
    }
    const raw = options?.backendId || options?.samplingBackend || options?.backend || "openocd";
    return String(raw).trim() || "openocd";
}

/**
 * Validates that a Worker session factory is registered for the requested identifier.
 * @param {string} factoryId
 */
function assertWorkerSessionFactory(factoryId) {
    const id = String(factoryId || "").trim();
    if (!id || !factories.has(id)) {
        throw backendError("BACKEND_NOT_FOUND", `No sampling worker factory registered for backend: ${id}`, {
            details: { workerFactoryId: id }
        });
    }
    return id;
}

/**
 * Creates a Worker-side sampling session using the registered factory for the requested backend.
 * @param {Record<string, any>} options
 * @param {Record<string, any>} handlers
 */
function createWorkerSession(options, handlers) {
    const factoryId = resolveWorkerBackendId(options);
    const factory = factories.get(factoryId);
    if (!factory) {
        throw backendError("BACKEND_NOT_FOUND", `No sampling worker factory registered for backend: ${factoryId}`, {
            details: { backendId: options?.backendId || factoryId, workerFactoryId: factoryId }
        });
    }
    return factory(options, handlers);
}

// Default built-in OpenOCD Worker session factory (lazy-loaded to avoid circular requires).
registerWorkerSessionFactory(
    "openocd",
    (config, handlers) => {
        const { ManagedOpenOcdSession } = require("../liveWatch");
        return new ManagedOpenOcdSession(config, handlers);
    },
    {
        sessionPolicy: {
            recordConnectionSuccess: true
        }
    }
);

registerWorkerSessionFactory(
    "probe-rs",
    (config, handlers) => {
        const { ProbeRsSamplingSession } = require("../probeRsSession");
        return new ProbeRsSamplingSession(config, handlers);
    },
    {
        initialCapabilities: {
            read: true,
            runtimeRead: false,
            write: false,
            peripherals: false,
            rtt: false
        },
        sessionPolicy: {
            recordConnectionSuccess: false,
            validateManagedWrites: false,
            filterStaleDegraded: true,
            requiresCleanupConfirmationOnDebugExit: true,
            deferStartupDisconnect: true,
            requiresElfIdentityCheck: true,
            runtimePointerRanges: true,
            rttNeedsTransitionSuspend: true,
            requiresExplicitStopOnStartError: false,
            resumableOnPlanRefresh: true,
            clearIntentOnStartFailure: true,
            degradedI18nKey: "live.nativeSamplingDegraded",
            requiresAlignedWordWrite: true,
            usesDescriptorRead: true,
            retryableWriteVerifyFailure: false
        }
    }
);

registerWorkerSessionFactory(
    "xrdap",
    (config, handlers) => {
        const { XrDapSamplingSession } = require("../xrdapSession");
        return new XrDapSamplingSession(config, handlers);
    },
    {
        initialCapabilities: {
            drainOnStop: true,
            noWriteHaltRisk: true,
            nonHaltingWordWrite: true,
            requiresDynamicCanWrite: true
        },
        sessionPolicy: {
            recordConnectionSuccess: true,
            batchedFrames: true,
            requiresDynamicCanWrite: true,
            tracksTargetEpoch: true,
            mapWriteErrorResultNames: true,
            preservePendingOnDisconnectCodes: Object.freeze(["XRDAP_SAMPLING_STOPPED"])
        }
    }
);

registerWorkerSessionFactory(
    "near-dap",
    (config, handlers) => {
        const { NearDapSamplingSession } = require("../nearDapSession");
        return new NearDapSamplingSession(config, handlers);
    },
    {
        initialCapabilities: {
            read: true,
            runtimeRead: true,
            write: true,
            peripherals: true,
            rtt: false,
            adaptiveSpeed: false,
            batchedFrames: true,
            drainOnStop: true,
            noWriteHaltRisk: true,
            nonHaltingWordWrite: true,
            requiresDynamicCanWrite: true
        },
        sessionPolicy: {
            recordConnectionSuccess: false,
            batchedFrames: true,
            requiresDynamicCanWrite: true,
            tracksTargetEpoch: true,
            mapWriteErrorResultNames: true
        }
    }
);

module.exports = {
    DEFAULT_WORKER_POLICY,
    registerWorkerSessionFactory,
    unregisterWorkerSessionFactory,
    hasWorkerSessionFactory,
    assertWorkerSessionFactory,
    getWorkerSessionFactory,
    getWorkerSessionDefaults,
    resolveWorkerBackendId,
    createWorkerSession
};
