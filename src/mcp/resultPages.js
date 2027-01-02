"use strict";

const { randomUUID } = require("node:crypto");
const { batchFailures } = require("./results");

const PAGE_BYTES = 24000;
const CACHE_BYTES = 8 * 1024 * 1024;
const LIFETIME = 300000;
const MAX_SNAPSHOTS = 8;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

// Split only between complete structured rows. Single oversized entries signal resultTooLarge
// instead of asking the model to manually concatenate raw JSON string fragments.
function rowPages(value, failures) {
    const key = [
        "rows",
        "samples",
        "results",
        "registers",
        "tasks",
        "variables",
        "locals",
        "stackFrames",
        "breakpoints",
        "threads",
        "changes",
        "entries",
        "symbols",
        "members",
        "peripherals",
        "operationResults"
    ].find((k) => Array.isArray(value[k]) && value[k].length);
    if (!key) return null;
    const { [key]: items, nextStart, ...header } = value;
    const base = { ...header, ...failures };
    const budget = PAGE_BYTES - bytes(base) - 512;
    if (budget < 1024) return null;
    const pages = [];
    let offset = 0,
        used = 0;
    function push(end) {
        pages.push({ ...base, [key]: items.slice(offset, end), resultOffset: offset, resultTotal: items.length });
        offset = end;
        used = 0;
    }
    for (let i = 0; i < items.length; i++) {
        const size = bytes(items[i]) + 1;
        if (size > budget) return null;
        if (used + size > budget) push(i);
        used += size;
    }
    push(items.length);
    if (nextStart !== undefined) pages.at(-1).nextStart = nextStart;
    return pages;
}

function objectPages(value, failures) {
    const mapKey = ["values", "summary"].find(
        (k) => value[k] && typeof value[k] === "object" && !Array.isArray(value[k]) && Object.keys(value[k]).length
    );
    if (!mapKey) return null;
    const { [mapKey]: mapObj, ...header } = value;
    const entries = Object.entries(mapObj);
    const base = { ...header, ...failures };
    const budget = PAGE_BYTES - bytes(base) - 512;
    if (budget < 1024) return null;
    const pages = [];
    let offset = 0;
    let used = 0;
    const push = (end) => {
        pages.push({
            ...base,
            [mapKey]: Object.fromEntries(entries.slice(offset, end)),
            resultOffset: offset,
            resultTotal: entries.length
        });
        offset = end;
        used = 0;
    };
    for (let i = 0; i < entries.length; i++) {
        const size = bytes({ [entries[i][0]]: entries[i][1] }) + 1;
        if (size > budget) return null;
        if (used + size > budget) push(i);
        used += size;
    }
    push(entries.length);
    return pages;
}

// Keep the response shape. Concatenating each split list across pages reconstructs
// its original order, including the global indices referenced by ELF sectionRefs.
function nestedPages(value, failures) {
    const lists = [];
    function extract(item, path) {
        if (!item || typeof item !== "object") return item;
        if (Array.isArray(item)) {
            if (path.length === 1 && path[0] === "regions")
                return item.map((region, i) => extract(region, [...path, i]));
            if (!item.length || path[0] === "failedIndices") return item;
            lists.push({ path, items: item });
            return [];
        }
        return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, extract(child, [...path, key])]));
    }
    const base = { ...extract(value, []), ...failures };
    const total = lists.reduce((n, list) => n + list.items.length, 0);
    const headerBytes = bytes(base);
    const budget = PAGE_BYTES - headerBytes - 512;
    if (!total || budget < 1024) return null;
    const pages = [];
    let offset = 0,
        used = 0,
        page;
    for (const { path, items } of lists) {
        let rows;
        for (const item of items) {
            const size = bytes(item) + 1;
            if (size > budget) return null;
            if (!page || used + size > budget) {
                if ((pages.length + 1) * headerBytes + pages.length * budget > CACHE_BYTES) return null;
                page = { ...structuredClone(base), resultOffset: offset, resultTotal: total };
                pages.push(page);
                rows = null;
                used = 0;
            }
            rows ??= path.reduce((parent, key) => parent[key], page);
            rows.push(item);
            used += size;
            offset++;
        }
    }
    return pages;
}

// Cursors are local to one MCP connection and one resolved tool/window.
// Immutable serialized pages allow replay without repeating any Bridge action.
function createResultPages(clock) {
    const snapshots = new Map();
    let used = 0;
    function remove(id) {
        const snapshot = snapshots.get(id);
        if (!snapshot) return;
        used -= snapshot.size;
        snapshots.delete(id);
        clock.cancel(snapshot.timer);
    }
    function methodOf(scope, cursor) {
        if (typeof cursor !== "string") return "";
        const [id] = cursor.split(".");
        const snapshot = snapshots.get(id);
        return snapshot && snapshot.scope === scope ? snapshot.method || "" : "";
    }
    function read(scope, cursor) {
        const [id, index] = cursor.split(".");
        const snapshot = snapshots.get(id);
        if (
            !snapshot ||
            snapshot.scope !== scope ||
            !/^[1-9]\d*$/.test(index) ||
            cursor !== id + "." + index ||
            !snapshot.pages[index] ||
            clock.now() >= snapshot.expires
        )
            throw Object.assign(new Error("Result cursor is invalid or expired"), { code: "RESULT_CURSOR_STALE" });
        return JSON.parse(snapshot.pages[index]);
    }
    function first(scope, value, method = "") {
        if (!value || typeof value !== "object") return value;
        const json = JSON.stringify(value);
        if (Buffer.byteLength(json) <= PAGE_BYTES) return value;
        const failures = batchFailures(value);
        const overflow = () => ({
            ...value,
            ...failures,
            resultTooLarge: true,
            hint: "Single entry exceeds page budget; narrow the request or query specific leaves/fields."
        });
        if (Buffer.byteLength(json) > CACHE_BYTES) return overflow();
        const parts =
            rowPages(value, failures) ||
            objectPages(value, failures) ||
            (["elf.analyze", "workspace.status"].includes(method) ? nestedPages(value, failures) : null);
        if (!parts) return overflow();
        const id = randomUUID();
        const pages = [];
        let size = 0;
        for (const [i, part] of parts.entries()) {
            const encoded = JSON.stringify({
                ...part,
                ...(i + 1 < parts.length
                    ? { resultCursor: id + "." + (i + 1), continueWith: "Same tool, resultCursor and workspaceId only" }
                    : {})
            });
            size += Buffer.byteLength(encoded);
            if (size > CACHE_BYTES) return overflow();
            pages.push(encoded);
        }
        while (used + size > CACHE_BYTES || snapshots.size >= MAX_SNAPSHOTS) remove(snapshots.keys().next().value);
        used += size;
        const timer = clock.schedule(() => remove(id), LIFETIME);
        timer?.unref?.();
        snapshots.set(id, { pages, size, scope, method, timer, expires: clock.now() + LIFETIME });
        return JSON.parse(pages[0]);
    }
    return { read, first, methodOf };
}

module.exports = { createResultPages, PAGE_BYTES };
