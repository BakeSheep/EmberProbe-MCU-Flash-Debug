"use strict";

const { backendError, validateBackendDescriptor } = require("./contract");

const DEFAULT_CONNECTION_KEYS = Object.freeze(["backend", "debugger", "mcu", "probeSerial"]);

class BackendRegistry {
    constructor() {
        /** @type {Map<string, any>} */
        this._backends = new Map();
    }

    /**
     * @param {Record<string, any>} descriptor
     */
    register(descriptor) {
        const validated = validateBackendDescriptor(descriptor);
        if (this._backends.has(validated.id))
            throw backendError("BACKEND_ALREADY_REGISTERED", `Backend already registered: ${validated.id}`);
        this._backends.set(validated.id, validated);
        return validated;
    }

    /**
     * @param {string} id
     */
    unregister(id) {
        return this._backends.delete(id);
    }

    /**
     * @param {string} id
     */
    get(id) {
        return this._backends.get(id) || null;
    }

    /**
     * @param {string} id
     */
    has(id) {
        return this._backends.has(id);
    }

    list() {
        return [...this._backends.values()].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    }

    /**
     * @param {string} activationMode
     */
    listByActivationMode(activationMode) {
        return this.list().filter((backend) => backend.activationMode === activationMode);
    }

    /**
     * @param {string} facetName
     */
    listWithFacet(facetName) {
        return this.list().filter((backend) => !!backend.facets?.[facetName]);
    }

    /**
     * Returns every workspace/user setting key declared by registered backends that affects hardware sessions.
     */
    allSettingKeys() {
        const keys = new Set(DEFAULT_CONNECTION_KEYS);
        for (const backend of this._backends.values()) {
            for (const key of backend.settingKeys || []) keys.add(key);
        }
        return [...keys];
    }
}

module.exports = { BackendRegistry, DEFAULT_CONNECTION_KEYS };
