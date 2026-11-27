"use strict";
const { isDeepStrictEqual } = require("node:util");
const { CACHE_KEYS } = require("../cacheKeys");

function appendMissingWatchItems(current, additions) {
    const result = Array.isArray(current) ? current.slice() : [];
    const names = new Set(result.map((item) => item?.name));
    for (const item of Array.isArray(additions) ? additions : []) {
        if (!item || typeof item.name !== "string" || !item.name || names.has(item.name)) continue;
        result.push(item);
        names.add(item.name);
    }
    return result;
}
class WatchListStore {
    constructor({ state, normalize, symbols, onChanged, onError, serialize = (items) => items }) {
        this.state = state;
        this.normalize = normalize;
        this.symbols = symbols;
        this.onChanged = onChanged;
        this.onError = onError;
        this.serialize = serialize;
        this.cache = new Map();
    }
    invalidate(key) {
        if (key === undefined) this.cache.clear();
        else this.cache.delete(key);
        this.onChanged();
    }
    read(key) {
        if (this.cache.has(key)) return this.cache.get(key);
        try {
            const items = this.normalize(this.state.get(key) || [], this.symbols(), key, true);
            this.cache.set(key, items);
            return items;
        } catch (error) {
            this.onError(error);
            return [];
        }
    }
    async save(key, items) {
        const saved = this.serialize(items);
        const planIdentities = (list) =>
            (Array.isArray(list) ? list : []).map(({ value, min, max, ...identity }) => identity);
        const previous = this.state.get(key) || [];
        const planChanged =
            key !== CACHE_KEYS.sidebarWriteList || !isDeepStrictEqual(planIdentities(previous), planIdentities(saved));
        await this.state.update(key, saved);
        if (planChanged) this.invalidate(key);
        else this.cache.delete(key);
        return planChanged;
    }
    async rebind(keys, symbols) {
        this.invalidate();
        const result = new Map();
        for (const key of new Set(keys)) {
            const previous = this.state.get(key) || [];
            const items = this.normalize(previous, symbols, key, true);
            const persisted = this.serialize(items);
            if (JSON.stringify(persisted) !== JSON.stringify(previous)) await this.state.update(key, persisted);
            this.cache.set(key, items);
            result.set(key, items);
        }
        return result;
    }
}
module.exports = { WatchListStore, appendMissingWatchItems };
