"use strict";
const { frontendConfiguration } = require("../services/frontendSettings");

const contract = require("./contract");
const { BackendRegistry } = require("./registry");
const { BackendRouter } = require("./router");
const { createOpenOcdBackend } = require("./openocd");
const { DEFAULT_BRIDGED_PROBE, createBridgedOpenOcdFacets, BridgedOpenOcdWrapper } = require("./openocd/bridgedFacets");
const { createProbeRsBackend } = require("./probeRs");
const { createXrDapBackend } = require("./xrdap");
const { createNearDapBackend } = require("./nearDap");
const { createExternalGdbBackend } = require("./externalGdb");

/**
 * Builds the default hardware backend registry with built-in adapters.
 * Workspace-selected, auto-overlay, and external adapters register here.
 * @param {any} host
 * @param {{ vscode: any, ManagedOpenOcdSession?: any, OpenOcdDebugController?: any, allocateDebugPorts?: Function, getRouter?: () => any }} modules
 */
function createDefaultBackendRegistry(host, modules) {
    const registry = new BackendRegistry();
    registry.register(createOpenOcdBackend(host, modules));
    registry.register(createProbeRsBackend(host, modules));
    registry.register(createXrDapBackend(host, modules));
    registry.register(createNearDapBackend(host, modules));
    registry.register(createExternalGdbBackend(host, modules));
    return registry;
}

/**
 * Builds a fallback BackendRouter wired to the built-in adapters for isolated tests or callers
 * that do not initialize full composition.js services.
 * @param {any} host
 * @param {{ vscode?: any, ManagedOpenOcdSession?: any, OpenOcdDebugController?: any, allocateDebugPorts?: Function }} [modules]
 */
function createDefaultBackendRouter(host, modules = {}) {
    /** @type {any} */
    let router = null;
    const registry = createDefaultBackendRegistry(host, {
        vscode: modules.vscode,
        ...modules,
        getRouter: () => router
    });
    const fallbackConfig = {
        get(key, fallback) {
            if (key === "backend") return host?._samplingConfiguration?.status?.()?.backend || fallback;
            return fallback;
        }
    };
    router = new BackendRouter({
        registry,
        getConfig: () => {
            const cfg = frontendConfiguration(modules.vscode);
            if (!cfg || typeof cfg.get !== "function") return fallbackConfig;
            return {
                get(key, fallback) {
                    const value = cfg.get(key, undefined);
                    if (value !== undefined) return value;
                    if (key === "backend") {
                        const fromStatus = host?._samplingConfiguration?.status?.()?.backend;
                        if (fromStatus) return fromStatus;
                    }
                    return fallback;
                }
            };
        },
        isBusy: () => !!(host?._probeCoordinator?.anyActive?.() || host?._debugBridge?.hasAnySession),
        getActiveOperations: () => [],
        t: (key, params) => host?._t?.(key, params) ?? key
    });
    return router;
}

module.exports = {
    ...contract,
    BackendRegistry,
    BackendRouter,
    createOpenOcdBackend,
    DEFAULT_BRIDGED_PROBE,
    createBridgedOpenOcdFacets,
    BridgedOpenOcdWrapper,
    createProbeRsBackend,
    createXrDapBackend,
    createNearDapBackend,
    createExternalGdbBackend,
    createDefaultBackendRegistry,
    createDefaultBackendRouter
};
