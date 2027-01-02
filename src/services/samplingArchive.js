"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { ArchiveEncoder, FILE_HEADER, scanArchive } = require("./samplingArchiveFormat");
const { compactSamplingArchive, indexSampleTime } = require("./samplingArchiveCompaction");
const { createSampleTimeFormatter } = require("./sampleTime");

const fsp = fs.promises;
const DEFAULT_MAX_BYTES = 4096 * 1024 * 1024;
// Backpressure engages at 4 MiB queued and releases only after draining below 1 MiB, so a slow disk does
// not toggle sample delivery on every write.
const BACKPRESSURE_BYTES = 4 * 1024 * 1024;
const RESUME_BYTES = 1024 * 1024;
const DRAIN_BATCH_BYTES = 256 * 1024;
const DRAIN_DELAY_MS = 150;
const AGENT_CSV_MAX_BYTES = 64 * 1024 * 1024;
const HISTORY_WINDOW_MS = 30 * 60 * 1000;

function codedError(code, message) {
    return Object.assign(new Error(message), { code });
}

const NUMERIC_CELL = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function quoteCsv(text) {
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// Data cells are dominated by negative readings, so a leading "-" only counts as a formula when
// the rest is not a plain number. Header names never contain numbers, hence the blanket rule below.
function dataCellSafe(text) {
    if (/^[=+@\t\r]/.test(text)) return `'${text}`;
    return text.startsWith("-") && !NUMERIC_CELL.test(text) ? `'${text}` : text;
}

function csvField(value) {
    return quoteCsv(dataCellSafe(String(value ?? "")));
}

function csvHeaderField(value) {
    const text = String(value ?? "");
    return quoteCsv(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text);
}

function processIsAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error && error.code === "EPERM";
    }
}

function cleanupStaleSamplingArchives(parentDir, currentPid = process.pid, isAlive = processIsAlive) {
    let names;
    try {
        names = fs.readdirSync(parentDir);
    } catch {
        return 0;
    }
    let removed = 0;
    for (const name of names) {
        const match = /^sampling-history-(\d+)-[0-9a-f]+$/i.exec(name);
        if (!match) continue;
        const pid = Number(match[1]);
        if (pid === currentPid || isAlive(pid)) continue;
        try {
            fs.rmSync(path.join(parentDir, name), { recursive: true, force: true });
            removed++;
        } catch {
            // A failed cleanup does not affect the current sampling session.
        }
    }
    return removed;
}

function sampleValueText(sample) {
    if (sample.value == null) {
        if (sample.valueText == null || sample.valueText === "-") return null;
        if (/^<unavailable\b/i.test(String(sample.valueText).trim())) return null;
        return String(sample.valueText);
    }
    if (sample.stringPreview) {
        if (typeof sample.value === "number" && Object.is(sample.value, -0)) return "-0";
        return String(sample.value);
    }
    if (sample.valueText != null) {
        const text = String(sample.valueText);
        if (/^<unavailable\b/i.test(text.trim())) {
            if (typeof sample.value === "number" && Object.is(sample.value, -0)) return "-0";
            return String(sample.value);
        }
        return text;
    }
    if (typeof sample.value === "number" && Object.is(sample.value, -0)) return "-0";
    return String(sample.value);
}

// Every CSV export starts with this header prefix; it identifies an interrupted export's ".part" leftover.
const CSV_PART_SIGNATURE = Buffer.from("﻿time,", "utf8");

async function isCsvExportLeftover(file) {
    try {
        if (!(await fsp.lstat(file)).isFile()) return false;
        const handle = await fsp.open(file, "r");
        try {
            const head = Buffer.alloc(CSV_PART_SIGNATURE.length);
            const { bytesRead } = await handle.read(head, 0, head.length, 0);
            return bytesRead === head.length && head.equals(CSV_PART_SIGNATURE);
        } finally {
            await handle.close();
        }
    } catch {
        return false;
    }
}

// Reuses "<target>.part" left by an interrupted export of the same target. Any other file with that name
// is not ours to delete, so the export then writes beside it under a unique ".part" name.
async function openCsvPart(targetPath) {
    const preferred = `${targetPath}.part`;
    const open = async (file) => ({ path: file, handle: await fsp.open(file, "wx", 0o600) });
    try {
        return await open(preferred);
    } catch (error) {
        if (error.code !== "EEXIST") throw error;
    }
    if (await isCsvExportLeftover(preferred)) {
        await fsp.rm(preferred, { force: true });
        try {
            return await open(preferred);
        } catch (error) {
            if (error.code !== "EEXIST") throw error;
        }
    }
    return open(`${targetPath}.${crypto.randomBytes(4).toString("hex")}.part`);
}

// A spectrum is already bounded and independent of the archive. Publish only a complete snapshot.
async function writeSpectrumCsv(target, plan) {
    if (!target || path.extname(target).toLowerCase() !== ".csv")
        throw codedError("EXPORT_PATH_INVALID", "A CSV output path is required");
    const temporary = target + "." + crypto.randomUUID() + ".part";
    const output = await fsp.open(temporary, "wx", 0o600);
    try {
        for (const chunk of plan.chunks()) await output.writeFile(chunk);
        await output.datasync();
        await output.close();
        await fsp.rename(temporary, target);
        return { rows: plan.rows, seriesCount: plan.seriesCount };
    } catch (error) {
        await output.close().catch(() => {});
        await fsp.rm(temporary, { force: true }).catch(() => {});
        throw error;
    }
}

class SamplingArchive {
    constructor(options) {
        this.rootDir = path.resolve(options.rootDir);
        this.dataPath = path.join(this.rootDir, "samples.bin");
        this.encoder = new ArchiveEncoder();
        this.timeIndex = [];
        this.indexedBytes = 0;
        this.maxBytes = Math.max(1024 * 1024, Number(options.maxBytes) || DEFAULT_MAX_BYTES);
        this.onError = options.onError || (() => {});
        this.onBackpressure = options.onBackpressure || (() => {});
        this.onWritten = options.onWritten || (() => {});
        this.compactArchive = options.compactArchive || compactSamplingArchive;
        this.queue = [];
        this.queuedBytes = 0;
        this.writtenBytes = 0;
        this.rows = 0;
        this.firstTimestampMs = null;
        this.lastTimestampMs = null;
        this.variables = new Set();
        this.scopes = new Map();
        this.generations = new Map();
        this.clearVersion = this.compactedThrough = 0;
        this.reclaiming = null;
        this.handle = null;
        this.drainPromise = null;
        this.drainTimer = null;
        this.exportPromise = null;
        this.activeReads = new Set();
        this.closed = false;
        this.failed = null;
        this.limitReached = false;
        this.backpressured = false;
        this.ready = this._reset().catch((error) => {
            this.failed = error;
            this.onError(error);
        });
    }

    async _reset() {
        await fsp.rm(this.rootDir, { recursive: true, force: true });
        await fsp.mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    }

    // Raising the limit lets a session that hit it record again; lowering it never discards written data.
    setMaxBytes(bytes) {
        this.maxBytes = Math.max(1024 * 1024, Number(bytes) || DEFAULT_MAX_BYTES);
        if (this.limitReached && !this.reclaiming && this.writtenBytes + this.queuedBytes < this.maxBytes)
            this.limitReached = false;
        return this.status();
    }

    status(scope = "") {
        const history = this.scopes.get(scope);
        return {
            active: !this.closed && !this.failed && !this.limitReached,
            rows: history?.rows || 0,
            bytes: this.writtenBytes + this.queuedBytes,
            variables: Array.from(history?.variables || []),
            firstTimestampMs: history?.firstTimestampMs ?? null,
            lastTimestampMs: history?.lastTimestampMs ?? null,
            error: this.failed?.message || null,
            limitReached: this.limitReached
        };
    }

    clear(scope = "") {
        // Logical reset isolates this consumer without disrupting other panels or active disk writes.
        this.generations.set(scope, (this.generations.get(scope) || 0) + 1);
        if (this.scopes.delete(scope)) this.clearVersion++;
    }

    reclaimCleared(waitFor) {
        if (this.reclaiming) {
            if (waitFor) (this.reclaimWaiters ||= []).push(waitFor);
            return this.reclaiming;
        }
        if (this.clearVersion === this.compactedThrough || this.closed || this.failed) return null;
        if (waitFor) (this.reclaimWaiters ||= []).push(waitFor);
        const readers = [this.exportPromise, ...this.activeReads];
        this.reclaiming = this._reclaim(readers).finally(() => {
            this.reclaiming = null;
            this.reclaimWaiters = [];
            this._drainReclaimBuffer();
            this._setBackpressure(this.queuedBytes >= RESUME_BYTES);
        });
        this._setBackpressure(true);
        return this.reclaiming;
    }

    _syncAggregateStats() {
        let firstTimestampMs = null;
        let lastTimestampMs = null;
        const variables = new Set();
        for (const history of this.scopes.values()) {
            if (history.firstTimestampMs != null)
                firstTimestampMs =
                    firstTimestampMs == null
                        ? history.firstTimestampMs
                        : Math.min(firstTimestampMs, history.firstTimestampMs);
            if (history.lastTimestampMs != null)
                lastTimestampMs =
                    lastTimestampMs == null
                        ? history.lastTimestampMs
                        : Math.max(lastTimestampMs, history.lastTimestampMs);
            for (const name of history.variables) variables.add(name);
        }
        this.firstTimestampMs = firstTimestampMs;
        this.lastTimestampMs = lastTimestampMs;
        this.variables = variables;
    }

    _drainReclaimBuffer() {
        if (!this.reclaimBuffer?.length) return;
        const buffered = this.reclaimBuffer;
        this.reclaimBuffer = [];
        for (const entry of buffered) {
            if (this.closed || this.failed || this.limitReached) break;
            if ((this.generations.get(entry.scope) || 0) !== entry.generation) continue;
            this._appendRowNow(entry.samples, entry.timestampMs, entry.scope);
        }
    }

    async _reclaim(readers) {
        await this.ready;
        await Promise.allSettled(readers);
        while (this.clearVersion !== this.compactedThrough && !this.closed && !this.failed) {
            while (this.reclaimWaiters?.length) await Promise.allSettled(this.reclaimWaiters.splice(0));
            if (this.closed || this.failed) return;
            if (this.scopes.size === 0) {
                if (this.drainTimer) clearTimeout(this.drainTimer);
                this.drainTimer = null;
                for (const item of this.queue) this.queuedBytes -= item.buffer.length;
                this.queue.length = 0;
                while (this.drainPromise) await this.drainPromise;
            } else {
                await this.flush();
            }
            while (this.reclaimWaiters?.length) await Promise.allSettled(this.reclaimWaiters.splice(0));
            if (this.closed || this.failed) return;
            const empty = this.scopes.size === 0;
            const dataPath = this.dataPath;
            const outputPath = path.join(this.rootDir, `samples-${crypto.randomBytes(8).toString("hex")}.bin`);
            const cutoff = this.indexedBytes;
            const oldLimit = this.maxBytes;
            const wasLimitReached = this.limitReached;
            const through = this.clearVersion;
            if (this.handle) await this.handle.close();
            this.handle = null;
            let compacted;
            try {
                compacted = await this.compactArchive({
                    dataPath,
                    outputPath,
                    cutoff,
                    generations: [...this.generations],
                    empty
                });
            } catch (error) {
                await fsp.rm(outputPath, { force: true }).catch(() => {});
                throw error;
            }
            this.dataPath = outputPath;
            this.encoder = new ArchiveEncoder(compacted.dictionary);
            this.timeIndex = compacted.timeIndex;
            this.rows = compacted.rows;
            this.writtenBytes = this.indexedBytes = compacted.bytes;
            this._syncAggregateStats();
            this.compactedThrough = through;
            this.limitReached =
                compacted.bytes >= this.maxBytes ||
                (wasLimitReached && compacted.bytes >= cutoff && oldLimit >= this.maxBytes);
            this.onWritten(compacted.bytes);
            await fsp.rm(dataPath, { force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
        }
    }

    appendFrames(rows, scope = "") {
        if (this.closed || this.failed || this.limitReached || !Array.isArray(rows) || !rows.length) return false;
        if (this.reclaiming) {
            let queued = false;
            for (const row of rows) {
                if (this._appendRow(row.samples, row.timestampMs, scope)) queued = true;
            }
            return queued;
        }
        const generation = this.generations.get(scope) || 0;
        let remaining = this.maxBytes - this.writtenBytes - this.queuedBytes;
        const buffers = [];
        const rowEntries = [];
        let batchBytes = 0;
        let lastTimestamp = null;
        let history = this.scopes.get(scope);
        for (const row of rows) {
            const values = Object.create(null);
            const identities = Object.create(null);
            for (const sample of Array.isArray(row.samples) ? row.samples : []) {
                if (!sample || typeof sample.name !== "string") continue;
                values[sample.name] = sampleValueText(sample);
                if (sample.historyIdentity) identities[sample.name] = sample.historyIdentity;
            }
            const keys = Object.keys(values);
            if (!keys.length) continue;
            const timestamp = Number(row.timestampMs) || Date.now();
            const header = this.rows === 0 && !buffers.length ? FILE_HEADER : Buffer.alloc(0);
            let encoded;
            try {
                encoded = this.encoder.encodeRow(
                    {
                        t: timestamp,
                        scope,
                        generation,
                        values: keys.map((key) => ({
                            key,
                            text: values[key],
                            identity: Object.hasOwn(identities, key) ? identities[key] : undefined
                        }))
                    },
                    remaining - header.length
                );
            } catch (error) {
                this.failed = error;
                this.onError(error);
                return false;
            }
            if (!encoded) {
                this.limitReached = true;
                this.onError(codedError("SAMPLING_ARCHIVE_FULL", "Sampling history reached its configured size limit"));
                break;
            }
            const rowBuf = header.length ? Buffer.concat([header, encoded]) : encoded;
            rowEntries.push({ offset: batchBytes, t: timestamp });
            buffers.push(rowBuf);
            batchBytes += rowBuf.length;
            remaining -= rowBuf.length;
            this.rows += 1;
            if (!history) {
                history = { rows: 0, variables: new Set(), firstTimestampMs: timestamp, lastTimestampMs: timestamp };
                this.scopes.set(scope, history);
            }
            history.rows++;
            for (const name of keys) {
                history.variables.add(name);
                this.variables.add(name);
            }
            history.firstTimestampMs = Math.min(history.firstTimestampMs, timestamp);
            history.lastTimestampMs = Math.max(history.lastTimestampMs, timestamp);
            this.firstTimestampMs =
                this.firstTimestampMs == null ? timestamp : Math.min(this.firstTimestampMs, timestamp);
            this.lastTimestampMs = this.lastTimestampMs == null ? timestamp : Math.max(this.lastTimestampMs, timestamp);
            lastTimestamp = timestamp;
        }
        if (!buffers.length) return false;
        const combined = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers, batchBytes);
        this.queue.push({ buffer: combined, t: lastTimestamp, rowEntries });
        this.queuedBytes += combined.length;
        if (this.queuedBytes >= BACKPRESSURE_BYTES) this._setBackpressure(true);
        this._scheduleDrain();
        return true;
    }

    append(samples, timestampMs, scope = "") {
        const groups = new Map();
        for (const sample of Array.isArray(samples) ? samples : []) {
            if (!sample || typeof sample.name !== "string") continue;
            const t = Number.isFinite(sample.t) ? sample.t : timestampMs;
            if (!groups.has(t)) groups.set(t, []);
            groups.get(t).push(sample);
        }
        let appended = false;
        for (const [t, group] of groups) {
            if (!this._appendRow(group, t, scope)) return false;
            appended = true;
        }
        return appended;
    }

    _appendRow(samples, timestampMs, scope) {
        if (this.closed || this.failed || this.limitReached) return false;
        if (this.reclaiming) {
            (this.reclaimBuffer ||= []).push({
                samples,
                timestampMs,
                scope,
                generation: this.generations.get(scope) || 0
            });
            return true;
        }
        return this._appendRowNow(samples, timestampMs, scope);
    }

    _appendRowNow(samples, timestampMs, scope) {
        if (this.closed || this.failed || this.limitReached) return false;
        const values = Object.create(null);
        for (const sample of Array.isArray(samples) ? samples : []) {
            if (!sample || typeof sample.name !== "string") continue;
            values[sample.name] = sampleValueText(sample);
        }
        if (!Object.keys(values).length) return false;
        const timestamp = Number(timestampMs) || Date.now();
        const generation = this.generations.get(scope) || 0;
        const identities = Object.fromEntries(
            (Array.isArray(samples) ? samples : [])
                .filter((sample) => sample?.historyIdentity)
                .map((sample) => [sample.name, sample.historyIdentity])
        );
        const header = this.rows === 0 ? FILE_HEADER : Buffer.alloc(0);
        const remaining = this.maxBytes - this.writtenBytes - this.queuedBytes - header.length;
        let buffer;
        try {
            buffer = this.encoder.encodeRow(
                {
                    t: timestamp,
                    scope,
                    generation,
                    values: Object.entries(values).map(([key, text]) => ({
                        key,
                        text,
                        identity: Object.hasOwn(identities, key) ? identities[key] : undefined
                    }))
                },
                remaining
            );
        } catch (error) {
            this.failed = error;
            this.onError(error);
            return false;
        }
        if (!buffer) {
            this.limitReached = true;
            this.onError(codedError("SAMPLING_ARCHIVE_FULL", "Sampling history reached its configured size limit"));
            return false;
        }
        if (header.length) buffer = Buffer.concat([header, buffer]);
        this.queue.push({ buffer, t: timestamp });
        this.queuedBytes += buffer.length;
        this.rows += 1;
        let history = this.scopes.get(scope);
        if (!history) {
            history = { rows: 0, variables: new Set(), firstTimestampMs: timestamp, lastTimestampMs: timestamp };
            this.scopes.set(scope, history);
        }
        history.rows++;
        for (const name of Object.keys(values)) {
            history.variables.add(name);
            this.variables.add(name);
        }
        history.firstTimestampMs = Math.min(history.firstTimestampMs, timestamp);
        history.lastTimestampMs = Math.max(history.lastTimestampMs, timestamp);
        this.firstTimestampMs = this.firstTimestampMs == null ? timestamp : Math.min(this.firstTimestampMs, timestamp);
        this.lastTimestampMs = this.lastTimestampMs == null ? timestamp : Math.max(this.lastTimestampMs, timestamp);
        if (this.queuedBytes >= BACKPRESSURE_BYTES) this._setBackpressure(true);
        this._scheduleDrain();
        return true;
    }

    _setBackpressure(active) {
        if (this.backpressured === active) return;
        this.backpressured = active;
        this.onBackpressure(active);
    }

    _scheduleDrain() {
        if (this.drainPromise || !this.queue.length || this.failed || this.closed) return;
        if (this.queuedBytes >= DRAIN_BATCH_BYTES) {
            this._ensureDrain();
        } else if (!this.drainTimer) {
            this.drainTimer = setTimeout(() => {
                this.drainTimer = null;
                this._ensureDrain();
            }, DRAIN_DELAY_MS);
        }
    }

    _ensureDrain() {
        if (this.drainTimer) clearTimeout(this.drainTimer);
        this.drainTimer = null;
        if (this.drainPromise) return this.drainPromise;
        if (!this.queue.length || this.failed) return null;
        this.drainPromise = this._drain()
            .catch((error) => {
                this.failed = error;
                this.queue.length = 0;
                this.queuedBytes = 0;
                this._setBackpressure(false);
                this.onError(error);
            })
            .finally(() => {
                this.drainPromise = null;
                this._scheduleDrain();
            });
        return this.drainPromise;
    }

    async _drain() {
        await this.ready;
        if (this.failed) throw this.failed;
        if (!this.handle) this.handle = await fsp.open(this.dataPath, "a+", 0o600);
        const batch = this.queue;
        this.queue = [];
        const buffer = Buffer.concat(batch.map((entry) => entry.buffer));
        const batchStart = this.writtenBytes;
        let offset = 0;
        while (offset < buffer.length) {
            const { bytesWritten } = await this.handle.write(buffer, offset, buffer.length - offset);
            if (!bytesWritten)
                throw codedError("SAMPLING_ARCHIVE_WRITE_FAILED", "Sampling history write made no progress");
            offset += bytesWritten;
            // In-flight bytes remain budgeted until the write completes.
            this.queuedBytes -= bytesWritten;
            this.writtenBytes += bytesWritten;
        }
        let recordOffset = batchStart;
        for (const entry of batch) {
            if (entry.rowEntries) {
                for (const rowEntry of entry.rowEntries) {
                    indexSampleTime(this.timeIndex, recordOffset + rowEntry.offset, rowEntry.t);
                }
            } else {
                indexSampleTime(this.timeIndex, recordOffset, entry.t);
            }
            recordOffset += entry.buffer.length;
        }
        this.indexedBytes = recordOffset;
        this.onWritten(this.indexedBytes);
        this._setBackpressure(
            !!this.reclaiming || this.queuedBytes >= (this.backpressured ? RESUME_BYTES : BACKPRESSURE_BYTES)
        );
    }

    async flush() {
        await this.ready;
        // A flush bypasses the batching delay, including bytes appended during an active write.
        while (this.drainPromise || (this.queue.length && !this.failed)) await this._ensureDrain();
        try {
            return (await fsp.stat(this.dataPath)).size;
        } catch (error) {
            if (error.code === "ENOENT") return 0;
            throw error;
        }
    }
    async historySource(scope) {
        if (this.reclaiming) await this.reclaiming.catch(() => {});
        const generation = this.generations.get(scope) || 0;
        const lastTimestampMs = this.status(scope).lastTimestampMs;
        await this.flush();
        // A new drain can start while flush's stat is pending. Its partial write must never
        // become a catch-up boundary; only fully written, indexed batches are seekable.
        const cutoff = this.indexedBytes;
        const block =
            lastTimestampMs == null
                ? null
                : this.timeIndex.find((entry) => entry.tMax >= lastTimestampMs - HISTORY_WINDOW_MS);
        return {
            scope,
            generation,
            lastTimestampMs,
            cutoff,
            dataPath: this.dataPath,
            dictionary: this.encoder.dictionary(),
            startOffset: block?.offset ?? 0
        };
    }

    exportCsv(request) {
        if (this.exportPromise) throw codedError("EXPORT_IN_PROGRESS", "A sampling history export is already running");
        this.exportPromise = this._exportCsv(request).finally(() => {
            this.exportPromise = null;
        });
        return this.exportPromise;
    }

    // A new drain can take ownership of the queue before a waiter on the last drain resumes.
    // Wait for the byte boundary observed at entry, and exclude appends even within the same batch.
    async historyRange({ from, to }, cutoff) {
        while (this.indexedBytes < cutoff && !this.failed) {
            const drain = this._ensureDrain();
            if (!drain) throw codedError("SAMPLING_ARCHIVE_READ_FAILED", "Missing pending archive batch");
            await drain;
        }
        const end = Math.min(this.indexedBytes, cutoff);
        let start = end,
            stop = end;
        for (const block of this.timeIndex) {
            if (block.offset >= end) break;
            if (block.tMax >= from && block.tMin <= to) {
                start = Math.min(start, block.offset);
                stop = end;
            } else if (start < end && stop === end) stop = block.offset;
        }
        return { path: this.dataPath, start, end: stop, historyTruncated: !!this.failed || this.limitReached };
    }

    async readHistory(scope, params, now, run, context) {
        if (this.reclaiming) await this.reclaiming.catch(() => {});
        const scan = (query) => run({ ...query, dictionary: this.encoder.dictionary() });
        const task = require("./agentHistory").readHistory(this, scope, params, now, scan, context);
        this.activeReads.add(task);
        try {
            return await task;
        } finally {
            this.activeReads.delete(task);
        }
    }

    readCsv(request) {
        if (this.closed) return Promise.reject(codedError("SAMPLING_ARCHIVE_CLOSED", "Sampling history is closed"));
        const task = this._readCsv(request).finally(() => this.activeReads.delete(task));
        this.activeReads.add(task);
        return task;
    }

    async _readCsv(request) {
        const outputPath = path.join(this.rootDir, `agent-export-${crypto.randomBytes(8).toString("hex")}.csv`);
        try {
            // Deliberately bypasses exportCsv's lock: that guard serialises user-facing exports to a
            // chosen path, whereas an Agent read writes to a unique temporary file and must not fail
            // just because the user happens to be exporting. flush() is reentrant, so this is safe.
            const result = await this._exportCsv({ ...request, outputPath, maxOutputBytes: AGENT_CSV_MAX_BYTES });
            if (!result.valueRows) throw codedError("CSV_EXPORT_EMPTY", "The selected range has no chart samples");
            if (request.inlineBytes && result.bytes > request.inlineBytes)
                return { ...result, csvOmitted: true, limitReached: this.limitReached };
            return { ...result, csv: await fsp.readFile(outputPath, "utf8"), limitReached: this.limitReached };
        } finally {
            await fsp.rm(outputPath, { force: true }).catch(() => {});
        }
    }

    async _exportCsv(request) {
        if (this.reclaiming) await this.reclaiming.catch(() => {});
        const targetPath = path.resolve(String(request.outputPath || ""));
        if (!request.outputPath || path.extname(targetPath).toLowerCase() !== ".csv") {
            throw codedError("EXPORT_PATH_INVALID", "A CSV output path is required");
        }
        const scope = request.scope || "";
        const generation = this.generations.get(scope) || 0;
        const available = this.status(scope).variables;
        const requested = Array.isArray(request.names) && request.names.length ? request.names : available;
        const names = [...new Set(requested.map(String))].filter((name) => available.includes(name));
        if (!names.length) throw codedError("CSV_EXPORT_EMPTY", "No recorded variables were selected");
        await this.flush();
        const cutoff = this.indexedBytes;
        if (!cutoff) throw codedError("CSV_EXPORT_EMPTY", "No sampled data is available");

        const fromMs = Number.isFinite(Number(request.fromMs)) ? Number(request.fromMs) : -Infinity;
        const toMs = Number.isFinite(Number(request.toMs)) ? Number(request.toMs) : Infinity;
        if (fromMs > toMs) throw codedError("INVALID_CSV_RANGE", "CSV export time range is invalid");

        // A visible ".part" name tells users the file is still being written; it is renamed atomically when done.
        let temporaryPath = "";
        const onProgress = typeof request.onProgress === "function" ? request.onProgress : null;
        const isCancelled = typeof request.isCancelled === "function" ? request.isCancelled : () => false;
        const cancelled = () => codedError("CSV_EXPORT_CANCELLED", "CSV export was cancelled");
        let output;
        let rowCount = 0;
        let valueRows = 0;
        let firstTimestampMs = null;
        let lastTimestampMs = null;
        let firstValueTimestampMs = null;
        let lastValueTimestampMs = null;
        const maxOutputBytes = Number.isFinite(request.maxOutputBytes) ? request.maxOutputBytes : Infinity;
        const tooLarge = () =>
            codedError("CSV_EXPORT_TOO_LARGE", "CSV result exceeds 64 MiB; use the chart's archive export");
        try {
            ({ path: temporaryPath, handle: output } = await openCsvPart(targetPath));
            // Display labels affect only the header; archived values stay keyed by ELF identity.
            const header = `﻿time,${names
                .map((name) => {
                    const label = request.displayNames?.get(name);
                    return csvHeaderField(typeof label === "string" && label ? label : name);
                })
                .join(",")}\r\n`;
            let outputBytes = Buffer.byteLength(header);
            if (outputBytes > maxOutputBytes) throw tooLarge();
            await output.write(header);
            const columns = new Map(names.map((name, index) => [name, index])),
                fromByCol = names.map((name) =>
                    Number.isFinite(request.channelFilters?.[name]?.historyFromMs)
                        ? request.channelFilters[name].historyFromMs
                        : -Infinity
                ),
                cells = new Array(names.length).fill(""),
                present = new Array(names.length).fill(false),
                channelColumn = [];
            let scopeId = -1,
                rowTime = 0,
                lines = [],
                pendingChars = 0;
            const iso = createSampleTimeFormatter();
            const writeLines = async () => {
                if (!lines.length) return;
                const text = lines.join("");
                lines = [];
                pendingChars = 0;
                outputBytes += Buffer.byteLength(text);
                if (outputBytes > maxOutputBytes) throw tooLarge();
                await output.write(text);
            };
            const visitor = {
                // Duplicate keys within a row keep the last value, like the former JSON records.
                lastValueOnly: true,
                definition(type, id, state) {
                    if (type === 1 && state.scopes[id] === scope) scopeId = id;
                    if (type === 2) {
                        const channel = state.channels[id];
                        const col = columns.get(channel.key) ?? -1;
                        const filter = col >= 0 ? request.channelFilters?.[channel.key] : null;
                        channelColumn[id] =
                            filter?.identity && channel.identity && channel.identity !== filter.identity ? -1 : col;
                    }
                },
                row(at, next, rowScope, rowGeneration, t) {
                    if (rowScope !== scopeId || rowGeneration !== generation || t < fromMs || t > toMs) return false;
                    rowTime = t;
                    cells.fill("");
                    present.fill(false);
                    return true;
                },
                select: (id) => channelColumn[id] >= 0,
                value(id, kind, number, text) {
                    const column = channelColumn[id];
                    if (rowTime < fromByCol[column]) return;
                    present[column] = kind !== 0;
                    // Finite numbers never need quoting or formula guards; other text keeps the CSV rules.
                    cells[column] =
                        kind === 0
                            ? ""
                            : kind === 4
                              ? csvField(text)
                              : Number.isFinite(number)
                                ? String(number)
                                : csvField(String(number));
                },
                rowEnd() {
                    const line = iso(rowTime) + "," + cells.join(",") + "\r\n";
                    lines.push(line);
                    pendingChars += line.length;
                    rowCount += 1;
                    if (present.includes(true)) {
                        valueRows += 1;
                        firstValueTimestampMs =
                            firstValueTimestampMs === null ? rowTime : Math.min(firstValueTimestampMs, rowTime);
                        lastValueTimestampMs =
                            lastValueTimestampMs === null ? rowTime : Math.max(lastValueTimestampMs, rowTime);
                    }
                    firstTimestampMs = firstTimestampMs === null ? rowTime : Math.min(firstTimestampMs, rowTime);
                    lastTimestampMs = lastTimestampMs === null ? rowTime : Math.max(lastTimestampMs, rowTime);
                }
            };
            let reported = -1;
            const scanned = await scanArchive(
                this.dataPath,
                {
                    end: cutoff,
                    onChunk: async (position, total) => {
                        if (isCancelled()) throw cancelled();
                        if (pendingChars >= 1024 * 1024) await writeLines();
                        const fraction = total ? position / total : 1;
                        if (onProgress && fraction - reported >= 0.01) {
                            reported = fraction;
                            onProgress(fraction);
                        }
                    }
                },
                visitor
            );
            if (scanned.end !== cutoff)
                throw codedError("SAMPLING_ARCHIVE_READ_FAILED", "The sampling archive contains an unreadable record");
            if (isCancelled()) throw cancelled();
            await writeLines();
            await output.datasync();
            await output.close();
            output = null;
            request.beforePublish?.(valueRows);
            await fsp.rename(temporaryPath, targetPath);
            return {
                outputPath: targetPath,
                bytes: outputBytes,
                rows: rowCount,
                valueRows,
                seriesCount: names.length,
                firstTimestampMs,
                lastTimestampMs,
                firstValueTimestampMs,
                lastValueTimestampMs
            };
        } catch (error) {
            if (output) await output.close().catch(() => {});
            if (temporaryPath) await fsp.rm(temporaryPath, { force: true }).catch(() => {});
            throw error;
        }
    }

    async dispose() {
        if (this.closed) return;
        this.closed = true;
        if (this.reclaiming) await this.reclaiming.catch(() => {});
        if (this.exportPromise) await this.exportPromise.catch(() => {});
        await Promise.allSettled([...this.activeReads]);
        await this.flush().catch(() => {});
        if (this.handle) await this.handle.close().catch(() => {});
        this.handle = null;
        await fsp.rm(this.rootDir, { recursive: true, force: true });
    }
}

module.exports = {
    SamplingArchive,
    csvField,
    csvHeaderField,
    writeSpectrumCsv,
    sampleValueText,
    cleanupStaleSamplingArchives,
    processIsAlive
};
