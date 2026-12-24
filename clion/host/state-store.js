"use strict";

const fs = require("fs");
const path = require("path");

function atomicWriteJson(filePath, data) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
}

function readJsonOrEmpty(filePath) {
    try {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
        // Missing or unreadable state starts empty.
    }
    return {};
}

class FileMemento {
    /**
     * @param {string | null} filePath
     */
    constructor(filePath = null) {
        this._filePath = filePath || null;
        this._values = new Map();
        this._syncKeys = [];
        if (this._filePath) {
            const initial = readJsonOrEmpty(this._filePath);
            for (const [key, value] of Object.entries(initial)) {
                this._values.set(key, value);
            }
        }
    }

    keys() {
        return [...this._values.keys()];
    }

    /**
     * @param {string} key
     * @param {any} [defaultValue]
     */
    get(key, defaultValue = undefined) {
        if (!this._values.has(key)) return defaultValue;
        const value = this._values.get(key);
        return value === undefined ? defaultValue : structuredClone(value);
    }

    /**
     * @param {string} key
     * @param {any} value
     */
    async update(key, value) {
        if (value === undefined) this._values.delete(key);
        else this._values.set(key, structuredClone(value));
        this._persist();
    }

    /**
     * @param {readonly string[]} keys
     */
    setKeysForSync(keys) {
        this._syncKeys = Array.isArray(keys) ? [...keys] : [];
    }

    toJSON() {
        const out = {};
        for (const [key, value] of this._values.entries()) {
            out[key] = value;
        }
        return out;
    }

    _persist() {
        if (!this._filePath) return;
        atomicWriteJson(this._filePath, this.toJSON());
    }
}

module.exports = { FileMemento, atomicWriteJson, readJsonOrEmpty };
