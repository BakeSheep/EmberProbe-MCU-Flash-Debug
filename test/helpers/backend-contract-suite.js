"use strict";

const assert = require("assert");
const { EventEmitter } = require("events");
const { scenario } = require("./scenario");
const {
    HARDWARE_FEATURES,
    CAPABILITY_STATES,
    validateBackendDescriptor,
    normalizeEndpoint
} = require("../../src/backends/contract");
const { BackendRegistry } = require("../../src/backends/registry");
const { BackendRouter } = require("../../src/backends/router");
const {
    registerWorkerSessionFactory,
    unregisterWorkerSessionFactory,
    createWorkerSession
} = require("../../src/backends/workerRegistry");
const samplingWorker = require("../../src/samplingWorker");

function createFakeWorkerPort() {
    const emitter = new EventEmitter();
    const sent = [];
    return {
        sent,
        on: (event, fn) => emitter.on(event, fn),
        postMessage: (msg) => sent.push(msg),
        emitHost: (msg) => emitter.emit("message", msg)
    };
}

/**
 * Reusable conformance suite for built-in and PR-contributed hardware backends.
 * Verifies descriptor metadata, capability matrix completeness, endpoint normalization,
 * router integration, and optional Worker session lifecycle (including batched frames & drainOnStop).
 *
 * @param {string} name
 * @param {(host: any, modules: any) => any} createBackend
 * @param {{
 *   host?: any,
 *   modules?: any,
 *   sampleEndpoints?: any[],
 *   workerFactoryId?: string,
 *   createMockWorkerSession?: (options: any, handlers: any) => any
 * }} [options]
 */
async function runBackendContractSuite(name, createBackend, options = {}) {
    const host = options.host || {
        _context: { workspaceState: { get: () => undefined } },
        _t: (key) => key
    };
    const modules = options.modules || {
        vscode: { workspace: { getConfiguration: () => ({ get: (_k, fallback) => fallback }) } }
    };

    await scenario(`[contract:${name}] descriptor and capability matrix conform to SPI`, () => {
        const descriptor = createBackend(host, modules);
        const validated = validateBackendDescriptor(descriptor);
        assert.strictEqual(validated.id, descriptor.id);
        assert.ok(validated.displayName.length > 0);
        assert.ok(validated.transportKinds.length > 0);

        const capabilities = descriptor.resolveCapabilities({});
        assert.ok(capabilities && typeof capabilities === "object");
        for (const feature of HARDWARE_FEATURES) {
            if (Object.hasOwn(capabilities, feature)) {
                const entry = capabilities[feature];
                assert.ok(
                    CAPABILITY_STATES.includes(entry.state),
                    `${name}.${feature} has invalid capability state: ${entry.state}`
                );
            }
        }
    });

    await scenario(`[contract:${name}] router integrates descriptor and reports unavailable features`, () => {
        const descriptor = createBackend(host, modules);
        const registry = new BackendRegistry();
        registry.register(descriptor);
        if (descriptor.activationMode !== "workspace-selected") {
            registry.register({
                id: "dummy-primary",
                displayName: "Dummy Primary",
                activationMode: "workspace-selected",
                transportKinds: ["usb"],
                resolveCapabilities: () => ({}),
                facets: {}
            });
        }
        const router = new BackendRouter({
            registry,
            defaultBackendId: descriptor.activationMode === "workspace-selected" ? descriptor.id : "dummy-primary",
            getConfig: () => ({
                get: (key, fallback) =>
                    key === "backend" && descriptor.activationMode === "workspace-selected" ? descriptor.id : fallback
            })
        });
        const status = router.status();
        assert.strictEqual(status.type, "backendStatus");
        for (const feature of HARDWARE_FEATURES) {
            assert.ok(status.capabilities[feature], `missing capability entry for ${feature}`);
            if (status.capabilities[feature].state === "unsupported") {
                assert.throws(() => router.assertAvailable(feature), { code: "BACKEND_UNSUPPORTED" });
            }
        }
    });

    if (Array.isArray(options.sampleEndpoints) && options.sampleEndpoints.length) {
        await scenario(`[contract:${name}] sample endpoints normalize cleanly`, () => {
            for (const raw of options.sampleEndpoints) {
                const normalized = normalizeEndpoint(raw);
                assert.ok(normalized.transportKind);
                assert.ok(normalized.endpoint);
                assert.ok(normalized.linkProfile && typeof normalized.linkProfile.defaultRpcTimeoutMs === "number");
            }
        });
    }

    if (options.workerFactoryId && typeof options.createMockWorkerSession === "function") {
        await scenario(
            `[contract:${name}] worker session factory supports start, frames, drainOnStop, stop`,
            async () => {
                const factoryId = `contract-test-${options.workerFactoryId}`;
                registerWorkerSessionFactory(factoryId, options.createMockWorkerSession);
                try {
                    const port = createFakeWorkerPort();
                    samplingWorker.run(port, { backendId: factoryId }, (opts, handlers) =>
                        createWorkerSession(opts, handlers)
                    );
                    port.emitHost({ id: 1, method: "start", args: [] });
                    await new Promise((resolve) => setImmediate(resolve));
                    const started = port.sent.find((m) => m.id === 1);
                    assert.ok(started && !started.error, "worker start must succeed");

                    port.emitHost({ id: 2, method: "stop", args: [] });
                    await new Promise((resolve) => setImmediate(resolve));
                    if (port.sent.some((m) => m.event === "samples")) {
                        port.emitHost({ ack: true });
                        await new Promise((resolve) => setImmediate(resolve));
                    }
                    const stopped = port.sent.find((m) => m.id === 2);
                    assert.ok(stopped && !stopped.error && stopped.result !== false, "worker stop must confirm exit");
                } finally {
                    unregisterWorkerSessionFactory(factoryId);
                }
            }
        );
    }
}

module.exports = { runBackendContractSuite, createFakeWorkerPort };
