"use strict";
const { randomUUID } = require("node:crypto");
const { scanArchive } = require("./samplingArchiveFormat");

function invalid(message, code = "INVALID_PARAMS") {
    throw Object.assign(new Error(message), { code });
}

// A cursor is an opaque, bounded continuation of a fixed byte range. Equal timestamps
// and new appends cannot move a page boundary. Never accept file paths or offsets from clients.
const pages = new WeakMap();
function pageStore(archive) {
    if (!pages.has(archive)) pages.set(archive, new Map());
    return pages.get(archive);
}

function time(value, fallback) {
    if (value === undefined) return fallback;
    // Date.parse alone interprets timezone-less input in the host's local timezone.
    if (typeof value === "string" && !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/i.test(value))
        invalid("Use epoch milliseconds or an ISO date-time with a timezone");
    const t = typeof value === "string" ? Date.parse(value) : value;
    if (!Number.isFinite(t)) invalid("Expected UTC timestamp or epoch milliseconds");
    return t;
}

function selection(status, params, now) {
    const { variables, lastSeconds, summaryOnly = false } = params;
    if (!Array.isArray(variables) || !variables.length || variables.length > 16 || typeof summaryOnly !== "boolean")
        invalid("Select 1 to 16 archived variables");
    if (!status.rows)
        invalid(
            "No archived samples. Sidebar display alone does not record chart history. Check workspace_status(sections: [charts]) and panelId.",
            "HISTORY_NOT_RECORDED"
        );
    const names = new Set();
    for (const name of variables) {
        if (typeof name !== "string" || !name.trim() || name.length > 512) invalid("Invalid series name");
        const matches = status.variables.includes(name)
            ? [name]
            : status.variables.filter((key) => key.startsWith(name + " ["));
        if (matches.length !== 1)
            invalid(
                "Choose an exact recorded series from workspace_status(sections: [charts]): " + name,
                "CSV_SERIES_NOT_FOUND"
            );
        names.add(matches[0]);
    }
    const to = time(params.to, now);
    if (lastSeconds !== undefined && (params.from !== undefined || !Number.isFinite(lastSeconds) || lastSeconds <= 0))
        invalid("Use lastSeconds or from");
    const from =
        lastSeconds === undefined
            ? time(params.from, Math.min(status.firstTimestampMs ?? to, to))
            : to - lastSeconds * 1000;
    if (!Number.isFinite(from) || from > to) invalid("Invalid history range");
    return { names: [...names], from, to, summaryOnly };
}

async function readHistory(archive, scope, params, now, run, context) {
    if (archive.closed) invalid("Archive closed", "SAMPLING_ARCHIVE_CLOSED");
    const cursors = pageStore(archive);
    const generation = archive.generations.get(scope) || 0;
    let page;
    let limit;
    if (params.cursor !== undefined) {
        if (
            Object.keys(params).some(
                (k) => !["cursor", "maxPoints", "panelId", "summaryOnly", "channelFilters"].includes(k)
            )
        )
            invalid("Pass the cursor without changing its selection");
        page = cursors.get(params.cursor);
        if (
            !page ||
            page.scope !== scope ||
            page.generation !== generation ||
            page.path !== archive.dataPath ||
            page.expires <= now
        )
            invalid("History changed or cursor expired. Start a new query", "HISTORY_CURSOR_STALE");
        if (params.summaryOnly !== undefined && params.summaryOnly !== page.summaryOnly)
            invalid("Cursor mode does not match the original query");
        limit = params.maxPoints ?? page.maxPoints ?? 200;
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) invalid("maxPoints must be 1..1000");
    } else {
        limit = params.maxPoints ?? 200;
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) invalid("maxPoints must be 1..1000");
        const status = archive.status(scope);
        const query = selection(status, params, now);
        const range = await archive.historyRange(query, status.bytes);
        page = {
            ...query,
            scope,
            generation,
            maxPoints: limit,
            ...(params.channelFilters ? { channelFilters: params.channelFilters } : {}),
            ...range,
            expires: now + 300000,
            historyTruncated: !!(status.limitReached || status.error || range.historyTruncated)
        };
    }
    const check = () => {
        if (
            context?.aborted ||
            archive.closed ||
            page.path !== archive.dataPath ||
            generation !== (archive.generations.get(scope) || 0)
        )
            invalid("History query interrupted", "HISTORY_CURSOR_STALE");
    };
    check();
    const { names, from, to, summaryOnly, historyTruncated } = page;
    // Stop just this scan at a chunk boundary. The shared Worker keeps processing live data.
    const cancel = context?.onAbort ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
    const off = cancel ? context.onAbort(() => Atomics.store(cancel, 0, 1)) : undefined;
    let result;
    try {
        result = await run({ ...page, limit, cancel });
    } finally {
        off?.();
    }
    check();
    let nextCursor;
    if (result.next !== undefined) {
        nextCursor = randomUUID();
        for (const [key, entry] of cursors) if (entry.expires <= now) cursors.delete(key);
        if (cursors.size >= 64) cursors.delete(cursors.keys().next().value);
        cursors.set(nextCursor, { ...page, maxPoints: limit, start: result.next, expires: now + 300000 });
    }
    return {
        names,
        from,
        to,
        summaryOnly,
        historyTruncated,
        rows: result.rows,
        summary: result.summary,
        summaryScope: "page",
        points: result.points,
        nextCursor
    };
}

// Executed on the history worker. Use the archive visitor to skip unrequested cells,
// preserve exact integer strings and avoid converting the archive to CSV or a row tree.
async function scanHistory({
    path,
    scope,
    generation,
    dictionary,
    names,
    channelFilters,
    from,
    to,
    start,
    end,
    limit,
    summaryOnly,
    cancel
}) {
    if (cancel && Atomics.load(cancel, 0)) invalid("History query cancelled", "HISTORY_CANCELLED");
    const id = dictionary.scopes.indexOf(scope);
    const columns = dictionary.channels.map((c) => {
        const col = names.indexOf(c.key);
        if (col < 0) return -1;
        const filter = channelFilters?.[c.key];
        if (filter?.identity && c.identity && c.identity !== filter.identity) return -1;
        return col;
    });
    const fromByCol = names.map((name) =>
        Number.isFinite(channelFilters?.[name]?.historyFromMs) ? channelFilters[name].historyFromMs : -Infinity
    );
    const summary = names.map(newSummary);
    const points = summaryOnly ? undefined : [];
    const stop = Symbol("page");
    let base = start ? start - 1 : 0,
        row,
        rowTime = 0,
        offset,
        selected,
        bytes = 0,
        next,
        rows = 0;
    const visitor = {
        lastValueOnly: true,
        row(at, _end, s, g, t) {
            if (id !== s || g !== generation || t < from || t > to) return false;
            offset = base + at;
            rowTime = t;
            selected = false;
            row = [t, ...names.map(() => null)];
            return true;
        },
        select: (key) => columns[key] >= 0,
        value(key, kind, number, text) {
            const col = columns[key];
            if (rowTime < fromByCol[col]) return;
            selected = true;
            row[col + 1] = kind === 0 ? null : kind === 4 ? text : Number.isFinite(number) ? number : String(number);
        },
        rowEnd() {
            if (!selected) return;
            if (points) {
                const size = JSON.stringify(row).length + 1;
                if (size > 32000) invalid("History row too large. Select fewer variables");
                if (points.length >= limit || bytes + size > 32000) {
                    next = offset;
                    throw stop;
                }
                bytes += size;
                points.push(row);
            }
            rows++;
            for (let i = 0; i < summary.length; i++) addValue(summary[i], row[i + 1]);
        }
    };
    try {
        const result = await scanArchive(
            path,
            {
                start,
                end,
                dictionary,
                chunkBytes: summaryOnly ? 262144 : 65536,
                onChunk(position) {
                    if (cancel && Atomics.load(cancel, 0)) invalid("History query cancelled", "HISTORY_CANCELLED");
                    base = position - 1;
                    if (position < end && position - start >= 16 * 1024 * 1024) {
                        next = position;
                        throw stop;
                    }
                }
            },
            visitor
        );
        if (result.end !== end) invalid("Incomplete sampling archive", "SAMPLING_ARCHIVE_READ_FAILED");
    } catch (error) {
        if (error !== stop) throw error;
    }
    return { rows, points, summary, next };
}

const EXACT_INT_BOUNDS = new WeakMap();

function newSummary() {
    return { count: 0, missing: 0, nonNumeric: 0, min: null, max: null, mean: null, last: null };
}

function numericMin(a, b) {
    if (a < b) return a;
    if (b < a) return b;
    return Object.is(a, -0) || Object.is(b, -0) ? -0 : a;
}

function numericMax(a, b) {
    if (a > b) return a;
    if (b > a) return b;
    return Object.is(a, -0) && Object.is(b, -0) ? -0 : 0;
}

function addBigInt(s, big) {
    const num = Number(big);
    const formatted = Number.isSafeInteger(num) ? num : big.toString(10);
    s.last = formatted;
    let bounds = EXACT_INT_BOUNDS.get(s);
    if (!bounds) {
        if (s.count === 0) {
            bounds = { min: big, max: big };
            EXACT_INT_BOUNDS.set(s, bounds);
        } else if (
            typeof s.min === "number" &&
            Number.isInteger(s.min) &&
            typeof s.max === "number" &&
            Number.isInteger(s.max)
        ) {
            const curMin = BigInt(s.min);
            const curMax = BigInt(s.max);
            bounds = { min: big < curMin ? big : curMin, max: big > curMax ? big : curMax };
            EXACT_INT_BOUNDS.set(s, bounds);
        }
    } else {
        if (big < bounds.min) bounds.min = big;
        if (big > bounds.max) bounds.max = big;
    }
    if (bounds) {
        const minNum = Number(bounds.min);
        const maxNum = Number(bounds.max);
        s.min = Number.isSafeInteger(minNum) ? minNum : bounds.min.toString(10);
        s.max = Number.isSafeInteger(maxNum) ? maxNum : bounds.max.toString(10);
    } else {
        s.min = s.count ? Math.min(Number(s.min), num) : num;
        s.max = s.count ? Math.max(Number(s.max), num) : num;
    }
    s.count++;
    s.mean = s.count === 1 ? num : s.mean + (num - s.mean) / s.count;
}

function addValue(s, v) {
    if (v == null) {
        s.missing++;
        return;
    }
    if (typeof v === "string") {
        const trimmed = v.trim();
        if (/^[+-]?\d+$/.test(trimmed)) {
            addBigInt(s, BigInt(trimmed));
            return;
        }
        if (trimmed === "-0" || trimmed === "-0.0") {
            v = -0;
        } else {
            const parsed = Number(trimmed);
            if (!trimmed || !Number.isFinite(parsed)) {
                s.last = v;
                s.nonNumeric++;
                return;
            }
            v = parsed;
        }
    }
    if (typeof v !== "number" || !Number.isFinite(v)) {
        s.last = v;
        s.nonNumeric++;
        return;
    }
    if (EXACT_INT_BOUNDS.has(s) && Number.isInteger(v) && !Object.is(v, -0)) {
        addBigInt(s, BigInt(v));
        return;
    }
    EXACT_INT_BOUNDS.delete(s);
    s.last = v;
    s.min = s.count ? numericMin(Number(s.min), v) : v;
    s.max = s.count ? numericMax(Number(s.max), v) : v;
    s.count++;
    s.mean = s.count === 1 ? v : s.mean + (v - s.mean) / s.count;
}
module.exports = { readHistory, scanHistory, newSummary, addValue };
