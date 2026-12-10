"use strict";

const { backendError } = require("./contract");

/** @type {Map<string, (options: any, handlers: any) => any>} */
const factories = new Map();

/**
 * Registers a Worker-side sampling session factory by backendId.
 * Factories must not depend on VS Code host APIs because they run inside samplingWorker.js.
 * @param {string} backendId
 * @param {(options: any, handlers: any) => any} factory
 */
function registerWorkerSessionFactory(backendId, factory) {
    if (typeof backendId !== "string" || !backendId)
        throw backendError("BACKEND_INVALID", "Worker session factory requires a non-empty backendId");
    if (typeof factory !== "function")
        throw backendError("BACKEND_INVALID", `Worker session factory for ${backendId} must be a function`);
    factories.set(backendId, factory);
}

/**
 * @param {string} backendId
 */
function unregisterWorkerSessionFactory(backendId) {
    return factories.delete(backendId);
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
 * Resolves the backend identifier carried by Worker options.
 * Supports `backendId` (canonical) as well as legacy `samplingBackend` / `backend` fields.
 * @param {Record<string, any>} [options]
 */
function resolveWorkerBackendId(options = {}) {
    const raw = options?.backendId || options?.samplingBackend || options?.backend || "openocd";
    return String(raw).trim() || "openocd";
}

/**
 * Creates a Worker-side sampling session using the registered factory for the requested backend.
 * @param {Record<string, any>} options
 * @param {Record<string, any>} handlers
 */
function createWorkerSession(options, handlers) {
    const backendId = resolveWorkerBackendId(options);
    const factory = factories.get(backendId);
    if (!factory) {
        throw backendError("BACKEND_NOT_FOUND", `No sampling worker factory registered for backend: ${backendId}`, {
            details: { backendId }
        });
    }
    return factory(options, handlers);
}

// Default built-in OpenOCD Worker session factory (lazy-loaded to avoid circular requires).
registerWorkerSessionFactory("openocd", (config, handlers) => {
    const { ManagedOpenOcdSession } = require("../liveWatch");
    return new ManagedOpenOcdSession(config, handlers);
});

registerWorkerSessionFactory("probe-rs", (config, handlers) => {
    const { ProbeRsSamplingSession } = require("../probeRsSession");
    return new ProbeRsSamplingSession(config, handlers);
});

registerWorkerSessionFactory("xrdap", (config, handlers) => {
    const { XrDapSamplingSession } = require("../xrdapSession");
    return new XrDapSamplingSession(config, handlers);
});

registerWorkerSessionFactory("near-dap", (config, handlers) => {
    const { NearDapSamplingSession } = require("../nearDapSession");
    return new NearDapSamplingSession(config, handlers);
});

module.exports = {
    registerWorkerSessionFactory,
    unregisterWorkerSessionFactory,
    hasWorkerSessionFactory,
    getWorkerSessionFactory,
    resolveWorkerBackendId,
    createWorkerSession
};
