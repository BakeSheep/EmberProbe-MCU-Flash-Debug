"use strict";

const fs = require("fs");
const path = require("path");

function atomicWriteJson(filePath, data) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const bytes = JSON.stringify(data, null, 2) + "\n";
    const fd = fs.openSync(tmpPath, "wx", 0o600);
    try {
        try {
            fs.writeFileSync(fd, bytes);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmpPath, filePath);
    } catch (error) {
        try {
            fs.unlinkSync(tmpPath);
        } catch {
            // Preserve the original save failure.
        }
        throw error;
    }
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
        // A failed save must not activate a grant or leak it into a later, unrelated save.
        const next = new Map(this._values);
        if (value === undefined) next.delete(key);
        else next.set(key, structuredClone(value));
        if (this._filePath) atomicWriteJson(this._filePath, Object.fromEntries(next));
        this._values = next;
    }

    /**
     * @param {readonly string[]} keys
     */
    setKeysForSync(keys) {
        this._syncKeys = Array.isArray(keys) ? [...keys] : [];
    }

    toJSON() {
        return Object.fromEntries(this._values);
    }
}

module.exports = { FileMemento, atomicWriteJson, readJsonOrEmpty };
