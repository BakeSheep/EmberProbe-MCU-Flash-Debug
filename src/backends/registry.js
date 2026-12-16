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
        for (const cmd of validated.commands || []) {
            if (this.getCommand(cmd.id))
                throw backendError("BACKEND_INVALID", `Command already registered by another backend: ${cmd.id}`);
        }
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

    listPickerBackends() {
        return [...this._backends.values()]
            .filter((backend) => backend.showInBackendPicker === true)
            .sort((a, b) => b.pickerPriority - a.pickerPriority || a.id.localeCompare(b.id));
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

    allCommands() {
        const commands = [];
        for (const backend of this.list()) {
            for (const entry of backend.commands || []) {
                commands.push({ backendId: backend.id, ...entry });
            }
        }
        return commands;
    }

    /**
     * @param {string} id
     */
    getCommand(id) {
        if (typeof id !== "string" || !id) return null;
        for (const backend of this._backends.values()) {
            const match = (backend.commands || []).find((entry) => entry.id === id);
            if (match) return { backendId: backend.id, ...match };
        }
        return null;
    }
}

module.exports = { BackendRegistry, DEFAULT_CONNECTION_KEYS };
