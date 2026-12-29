"use strict";

const fs = require("fs");
const { randomUUID } = require("crypto");
const { setTimeout: delay } = require("timers/promises");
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

function readJsonOrEmpty(filePath, strict = false) {
    try {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
        if (strict) throw new Error("Invalid shared state");
    } catch (error) {
        if (strict && error.code !== "ENOENT") throw error;
        // Missing or unreadable state starts empty.
    }
    return {};
}

function recoverSharedLock(lock) {
    try {
        const [owner] = fs.readdirSync(lock);
        if (owner) {
            const match = /^(\d+)-[0-9a-f-]+$/.exec(owner);
            if (!match) return;
            try {
                process.kill(Number(match[1]), 0);
                return;
            } catch (error) {
                if (error.code !== "ESRCH") return;
            }
            fs.unlinkSync(path.join(lock, owner));
        }
        fs.rmdirSync(lock);
    } catch {
        // A concurrent writer released or replaced the lock. Retry acquisition.
    }
}

// Publish a nonempty directory atomically. A stale owner can only remove its
// own unique marker, never a later writer's lock. No waits inside the lock.
async function updateShared(file, write) {
    const lock = file + ".lock";
    const marker = process.pid + "-" + randomUUID();
    const candidate = lock + "-" + marker;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(candidate, { mode: 0o700 });
    try {
        fs.writeFileSync(path.join(candidate, marker), "");
        for (let attempt = 0; attempt < 200; attempt++) {
            try {
                fs.renameSync(candidate, lock);
            } catch (error) {
                if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
                recoverSharedLock(lock);
                await delay(10);
                continue;
            }
            try {
                return write(new Map(Object.entries(readJsonOrEmpty(file, true))));
            } finally {
                fs.unlinkSync(path.join(lock, marker));
                try {
                    fs.rmdirSync(lock);
                } catch {
                    /* Already acquired by another writer. */
                }
            }
        }
        throw new Error("Shared state is busy");
    } finally {
        fs.rmSync(candidate, { recursive: true, force: true });
    }
}

class FileMemento {
    /**
     * @param {string | null} filePath
     * @param {boolean} shared
     */
    constructor(filePath = null, shared = false) {
        this._shared = shared && !!filePath;
        this._filePath = filePath || null;
        this._values = new Map();
        this._cachedStatKey = null;
        this._syncKeys = [];
        if (this._filePath && !this._shared) this._values = new Map(Object.entries(readJsonOrEmpty(this._filePath)));
    }

    _current() {
        if (!this._shared) return this._values;
        try {
            const stat = fs.statSync(this._filePath, { bigint: true });
            const key = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
            if (key !== this._cachedStatKey) {
                this._values = new Map(Object.entries(readJsonOrEmpty(this._filePath)));
                this._cachedStatKey = key;
            }
        } catch {
            this._values = new Map();
            this._cachedStatKey = null;
        }
        return this._values;
    }

    keys() {
        return [...this._current().keys()];
    }

    /**
     * @param {string} key
     * @param {any} [defaultValue]
     */
    get(key, defaultValue = undefined) {
        const value = this._current().get(key);
        if (value === undefined) return defaultValue;
        return value && typeof value === "object" ? structuredClone(value) : value;
    }

    /**
     * @param {string} key
     * @param {any} value
     */
    update(key, value) {
        const task = this._save(key, value);
        // Serialize calls within this host even while another project holds the lock.
        // Callers still receive the original rejection. A failed write must not block later saves.
        if (this._shared) this._lastWrite = task.catch(() => {});
        return task;
    }

    async flush() {
        await this._lastWrite;
    }

    async _save(key, value) {
        // A failed save must not activate a grant or leak it into a later, unrelated save.
        const saved = structuredClone(value);
        if (this._lastWrite) await this._lastWrite;
        const write = (next) => {
            if (saved === undefined) next.delete(key);
            else next.set(key, saved);
            if (this._filePath) atomicWriteJson(this._filePath, Object.fromEntries(next));
            if (this._shared) this._cachedStatKey = null;
            else this._values = next;
        };
        if (this._shared) return updateShared(this._filePath, write);
        write(new Map(this._values));
    }

    /**
     * @param {readonly string[]} keys
     */
    setKeysForSync(keys) {
        this._syncKeys = Array.isArray(keys) ? [...keys] : [];
    }

    toJSON() {
        return Object.fromEntries(this._current());
    }
}

module.exports = { FileMemento, atomicWriteJson, readJsonOrEmpty };
