"use strict";

const { randomUUID } = require("node:crypto");
const { batchFailures } = require("./results");

const PAGE_BYTES = 40000;
const CACHE_BYTES = 32 * 1024 * 1024;
const LIFETIME = 600000;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

// Split only between complete rows. A single oversized entry, or an
// oversized envelope, needs lossless JSON fragments instead.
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

function fragments(value, json, failures) {
    const base = {
        status: typeof value.status === "string" ? value.status : undefined,
        sessionId: value.sessionId,
        stopEpoch: value.stopEpoch,
        inspectionEpoch: value.inspectionEpoch,
        failedIndices: value.failedIndices,
        ...failures,
        format: "Concatenate jsonPart strings in order, then parse JSON."
    };
    const budget = PAGE_BYTES - bytes(base) - 512;
    if (budget < 1024) return null;
    const pages = [];
    for (let start = 0; start < json.length;) {
        let end = Math.min(json.length, start + budget);
        while (bytes(json.slice(start, end)) > budget) end = start + Math.floor((end - start) / 2);
        pages.push({ ...base, jsonPart: json.slice(start, end), resultOffset: start, resultTotal: json.length });
        start = end;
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
        const overflow = () => ({ ...value, ...failures, resultTooLarge: true });
        if (Buffer.byteLength(json) > CACHE_BYTES) return overflow();
        const parts = rowPages(value, failures) || objectPages(value, failures) || fragments(value, json, failures);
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
        while (used + size > CACHE_BYTES || snapshots.size >= 16) remove(snapshots.keys().next().value);
        used += size;
        const timer = clock.schedule(() => remove(id), LIFETIME);
        timer?.unref?.();
        snapshots.set(id, { pages, size, scope, method, timer, expires: clock.now() + LIFETIME });
        return JSON.parse(pages[0]);
    }
    return { read, first, methodOf };
}
module.exports = { createResultPages };
