"use strict";

const contract = require("./contract");
const { BackendRegistry } = require("./registry");
const { BackendRouter } = require("./router");
const { createOpenOcdBackend } = require("./openocd");
const { createProbeRsBackend } = require("./probeRs");
const { createExternalGdbBackend } = require("./externalGdb");
const { createNearDapBackend } = require("./nearDap");

/**
 * Builds the default hardware backend registry with built-in adapters.
 * Workspace-selected and external adapters register here.
 * @param {any} host
 * @param {{ vscode: any, ManagedOpenOcdSession?: any, OpenOcdDebugController?: any, allocateDebugPorts?: Function }} modules
 */
function createDefaultBackendRegistry(host, modules) {
    const registry = new BackendRegistry();
    registry.register(createOpenOcdBackend(host, modules));
    registry.register(createProbeRsBackend(host, modules));
    registry.register(createExternalGdbBackend(host, modules));
    registry.register(createNearDapBackend(host, modules));
    return registry;
}

module.exports = {
    ...contract,
    BackendRegistry,
    BackendRouter,
    createOpenOcdBackend,
    createExternalGdbBackend,
    createNearDapBackend,
    createDefaultBackendRegistry
};
