"use strict";
const elfSymbols = require("../elfSymbols");
const { serializeError, toUiError } = require("./errorEnvelope");
const { buildChartHistoryItems } = require("./liveWatchService");
const { estimateHistoryBytes, MAX_BACKLOG_BYTES } = require("./chartHistoryService");
const { SYSTEM_CLOCK } = require("../samplingClock");
// Backoff before each chart-history worker restart attempt (at most three per run/clear).
const CHART_HISTORY_RECOVERY_DELAYS_MS = Object.freeze([250, 1000, 3000]);

function afterTimestamp(ts) {
    return ts + Math.max(0.0005, Math.abs(ts) * Number.EPSILON * 2);
}

// Feeds each chart panel's samples to the chart history cache and restores panels from the sampling archive: batched
// appends within the shared backlog budget, per-panel history items, archive restores, worker restarts after a failure,
// and the one-time "history limited" notice. host is the MainViewProvider.
class ChartHistoryFeed {
    constructor(host, clock = SYSTEM_CLOCK) {
        this.host = host;
        this.clock = clock;
        // Chart windows can be closed while the archive and its observation boundaries still exist.
        this.itemsByScope = new Map();
        this.runtimeLeavesByScope = new Map();
        /** @type {Set<Promise<void>>} */
        this.pendingAppends = new Set();
        // Bytes batched on the host and not yet sent to the worker.
        this.queuedBytes = 0;
        /** @type {Promise<void> | null} */
        this.recovery = null;
        /** @type {readonly number[]} */
        this.recoveryDelaysMs = CHART_HISTORY_RECOVERY_DELAYS_MS;
        this.recoveryAttempts = 0;
        this.limitedWarned = false;
        this.recoveryErrorWarned = false;
        this.lastSampleTimestamp = undefined;
    }
    noteSampleTime(timestamp, entry = null) {
        if (!Number.isFinite(timestamp)) return;
        if (this.lastSampleTimestamp === undefined || timestamp > this.lastSampleTimestamp)
            this.lastSampleTimestamp = timestamp;
        if (entry && (entry.lastSampleTimestamp === undefined || timestamp > entry.lastSampleTimestamp))
            entry.lastSampleTimestamp = timestamp;
    }
    resetSessionTimestamps() {
        this.lastSampleTimestamp = undefined;
        for (const entry of this.host._livePanels?.values() || []) {
            entry.historyClearedAt = undefined;
            entry.lastSampleTimestamp = undefined;
        }
    }
    _currentSampleCutoff(entry, scope) {
        const archiveStatus = this.host._samplingArchive?.status?.(scope);
        const archiveLast =
            archiveStatus?.rows > 0 && Number.isFinite(archiveStatus.lastTimestampMs)
                ? archiveStatus.lastTimestampMs
                : -Infinity;
        const cutoff = Math.max(
            Number.isFinite(entry.historyClearedAt) ? entry.historyClearedAt : -Infinity,
            Number.isFinite(entry.lastSampleTimestamp) ? entry.lastSampleTimestamp : -Infinity,
            Number.isFinite(this.lastSampleTimestamp) ? this.lastSampleTimestamp : -Infinity,
            archiveLast
        );
        return Number.isFinite(cutoff) ? cutoff : undefined;
    }
    resetWarnings() {
        this.limitedWarned = false;
        this.recoveryErrorWarned = false;
        this.recoveryAttempts = 0;
    }
    archiveStatus(entry) {
        return this.host._samplingArchive.status(this.host._debugSamplingScope(entry.watchKey));
    }
    async clear(entry, requestedRevision = 0) {
        const { _chartHistory: history, _samplingArchive: archive } = this.host;
        const scope = this.host._debugSamplingScope(entry.watchKey);
        const revision = Math.max((entry.historyRevision || 0) + 1, requestedRevision);
        const cutoff = this._currentSampleCutoff(entry, scope);
        const wasLimited = !!archive.limitReached;
        const needsRecovery = !!(history?.failed && !history.disposed && !this.host._shutdownPromise);
        this.resetWarnings();
        this.discardAppend(entry);
        entry.historyClearedAt = cutoff;
        entry.historyRevision = revision;
        if (entry.historyItems) {
            entry.historyItems = entry.historyItems.map(({ historyFromMs: _from, ...item }) => item);
            this.itemsByScope.set(scope, entry.historyItems);
        }
        archive.clear(scope);
        entry.latestSamples?.clear();
        if (entry._batchTimer) clearTimeout(entry._batchTimer);
        entry._batchTimer = null;
        entry._pendingScalars = [];
        entry._pendingComposites = [];
        const clearTask =
            history && !history.failed ? history.request("clear", [scope, archive.generations?.get(scope) || 0]) : null;
        const reclaimTask = archive.reclaimCleared?.(clearTask);
        clearTask?.catch(() => {});
        reclaimTask?.catch(() => {});
        let clearError = null;
        try {
            if (clearTask) {
                try {
                    await clearTask;
                    if (entry.historyRevision === revision) {
                        entry._historyRecoveryReady = true;
                        entry._historyRestoreGapTick = null;
                    }
                } catch (error) {
                    clearError = error;
                }
            }
            await reclaimTask;
            if (clearError) throw clearError;
        } finally {
            if (archive.dataPath !== undefined) {
                history?.archiveProgress?.(
                    {
                        dataPath: archive.dataPath,
                        bytes: archive.indexedBytes,
                        limited: archive.limitReached || !!archive.failed
                    },
                    true
                );
            }
            const limited = !!(archive.limitReached || archive.failed);
            const budget = this.host._samplingArchiveBudget?.();
            if (budget) {
                const message = { type: "archiveBudget", archive: budget, limitCleared: wasLimited && !limited };
                if (this.host._postLive) this.host._postLive(message);
                else if (!entry.disposed && entry.historyRevision === revision) entry.post?.(message);
            }
            if (!entry.disposed && entry.historyRevision === revision) {
                entry.post?.({ type: "samplingHistoryCleared", historyRevision: revision });
            }
            if (needsRecovery && history?.failed) void this.recover();
        }
        return revision;
    }
    handleError(error) {
        if (["CHART_HISTORY_FULL", "CHART_HISTORY_BACKPRESSURE"].includes(error.code)) {
            this.warnLimited();
            return;
        }
        // Sampling and the archive of record continue while the cache is unavailable.
        for (const entry of this.host._livePanels.values()) {
            entry._historyRecoveryReady = false;
            this.discardAppend(entry);
        }
        void this.recover();
    }
    warnLimited() {
        if (this.limitedWarned) return;
        this.limitedWarned = true;
        // Shown once as a Live Watch notice where the chart is, not as a popup.
        this.host._postLive({ type: "chartHistoryLimited" });
    }
    limit(entry, scope, tick) {
        this.discardAppend(entry);
        const revision = entry.historyRevision || 0;
        const marker = entry._historyLimit;
        if (marker?.scope === scope && marker.revision === revision) return marker.task;
        const task = this.host._chartHistory.limit
            ? this.host._chartHistory.limit(scope, tick)
            : this.host._chartHistory.request("markLimited", [scope, tick]);
        const pending = (this.pendingAppends ||= new Set());
        const tracked = task
            .then((status) => {
                if (status?.limited) this.warnLimited();
            })
            .catch((error) => this.host._chartHistory.fail(error))
            .finally(() => {
                pending.delete(tracked);
                if (entry._historyLimit?.task === tracked) entry._historyLimit = null;
            });
        entry._historyLimit = { scope, revision, task: tracked };
        pending.add(tracked);
        return tracked;
    }
    discardAppend(entry) {
        if (entry._historyBatchTimer) clearTimeout(entry._historyBatchTimer);
        entry._historyBatchTimer = null;
        this.queuedBytes = Math.max(0, (this.queuedBytes || 0) - (entry._historyBatch?.bytes || 0));
        entry._historyBatch = null;
    }
    queueAppend(entry, samples, tick) {
        if (!this.host._chartHistory || !samples.length) return;
        if (entry._historyRestoreTask || (this.recovery && !entry._historyRecoveryReady)) {
            entry._historyRestoreGapTick = tick;
            return;
        }
        if (this.host._chartHistory.failed) return;
        const scope = this.host._debugSamplingScope(entry.watchKey);
        const revision = entry.historyRevision || 0;
        if (entry._historyBatch && (entry._historyBatch.scope !== scope || entry._historyBatch.revision !== revision))
            this.discardAppend(entry);
        const bytes = estimateHistoryBytes([scope, samples, tick]);
        const queuedBytes = (this.queuedBytes || 0) + bytes;
        // Host batching and worker IPC share the existing backlog budget.
        if (queuedBytes + (this.host._chartHistory.queuedBytes || 0) > MAX_BACKLOG_BYTES) {
            this.limit(entry, scope, tick);
            return;
        }
        const batch = (entry._historyBatch ||= { scope, revision, samples: [], tick, bytes: 0 });
        batch.tick = Math.max(batch.tick, tick);
        batch.bytes += bytes;
        this.queuedBytes = queuedBytes;
        for (const sample of samples) batch.samples.push(sample.t == null ? { ...sample, t: tick } : sample);
        if (batch.bytes >= 256 * 1024) this.flushAppend(entry);
        else if (!entry._historyBatchTimer) entry._historyBatchTimer = setTimeout(() => this.flushAppend(entry), 20);
    }
    flushAppend(entry) {
        const batch = entry._historyBatch;
        this.discardAppend(entry);
        if (
            !batch ||
            !this.host._chartHistory ||
            this.host._chartHistory.failed ||
            entry._historyRestoreTask ||
            (this.recovery && !entry._historyRecoveryReady) ||
            batch.scope !== this.host._debugSamplingScope(entry.watchKey) ||
            batch.revision !== (entry.historyRevision || 0)
        )
            return;
        batch.samples.sort((a, b) => a.t - b.t);
        const pending = (this.pendingAppends ||= new Set());
        const task = this.host._chartHistory
            .request("append", [batch.scope, batch.samples, batch.tick], batch.bytes)
            .then((status) => {
                if (status?.limited) this.warnLimited();
            })
            .catch((error) => {
                if (["CHART_HISTORY_FULL", "CHART_HISTORY_BACKPRESSURE"].includes(error.code))
                    return this.limit(entry, batch.scope, batch.tick);
                this.host._chartHistory.fail(error);
            })
            .finally(() => pending.delete(task));
        pending.add(task);
        return task;
    }
    flushPending() {
        for (const entry of this.host._livePanels?.values() || []) this.flushAppend(entry);
        return Promise.all([...(this.pendingAppends || [])]);
    }
    configure(entry, acquisitionTime) {
        if (!this.host._chartHistory) return;
        if (this.host._watchListsReady?.() === false) return;
        const scope = this.host._debugSamplingScope(entry.watchKey);
        const watched = this.host._scalarWatchList(entry.watchKey);
        const owners = new Set(watched.map((item) => item.name));
        let runtimeLeaves = this.runtimeLeavesByScope.get(scope);
        if (!runtimeLeaves) {
            runtimeLeaves = new Map();
            this.runtimeLeavesByScope.set(scope, runtimeLeaves);
        }
        if (entry.runtimeHistoryLeaves && entry.runtimeHistoryLeaves !== runtimeLeaves) {
            for (const [k, v] of entry.runtimeHistoryLeaves) runtimeLeaves.set(k, v);
        }
        entry.runtimeHistoryLeaves = runtimeLeaves;
        for (const [name, leaf] of runtimeLeaves) if (!owners.has(leaf.runtimeOwner)) runtimeLeaves.delete(name);
        const items = buildChartHistoryItems(watched, elfSymbols, [...runtimeLeaves.values()]);
        const identity = (item) => JSON.stringify([item.type, item.address, item.bitOffset, item.bitSize]);
        const previousItems = this.itemsByScope.get(scope);
        if (!entry.archiveOnly && entry.historyScope && entry.historyScope !== scope) {
            this.discardAppend(entry);
            this.host._chartHistory
                .request("remove", [entry.historyScope])
                .catch((error) => this.host._chartHistory.fail(error));
        }
        entry.historyScope = scope;
        const signature = JSON.stringify([scope, items]);
        if (entry.historySignature === signature && entry.historyItems === previousItems) return;
        const previous = new Map((previousItems || []).map((item) => [item.name, item]));
        let defaultFromMs;
        if (Number.isFinite(acquisitionTime)) {
            defaultFromMs = acquisitionTime;
        } else {
            const archiveStatus = this.host._samplingArchive?.status?.(scope);
            if (archiveStatus?.rows > 0) {
                const last = this._currentSampleCutoff(entry, scope);
                if (Number.isFinite(last)) defaultFromMs = afterTimestamp(last);
            }
        }
        this.flushAppend(entry);
        entry.historySignature = signature;
        entry.historyItems = items.map((item) => {
            const prev = previous.get(item.name);
            const itemIdentity = identity(item);
            const historyFromMs = prev && prev.historyIdentity === itemIdentity ? prev.historyFromMs : defaultFromMs;
            return {
                ...item,
                historyIdentity: itemIdentity,
                ...(historyFromMs !== undefined ? { historyFromMs } : {})
            };
        });
        entry.historyIdentities = new Map(entry.historyItems.map((item) => [item.name, item.historyIdentity]));
        entry.historyTypes = new Map(entry.historyItems.map((item) => [item.name, item.type]));
        entry.archiveNames = new Map(entry.historyItems.map((item) => [item.name, `${item.name} [${item.type}]`]));
        this.itemsByScope.set(scope, entry.historyItems);
        if (entry.archiveOnly) return;
        this.host._chartHistory
            .request("configure", [scope, entry.historyItems, this.host._samplingArchive.generations?.get(scope) || 0])
            .then((status) => {
                if (entry.historySignature === signature && entry.ready)
                    entry.post({ type: "chartHistoryStatus", ...status, historyRevision: entry.historyRevision || 0 });
            })
            .catch((error) => this.host._chartHistory.fail(error));
    }
    restore(entry, names, recoveryToken) {
        if (entry._historyRestoreTask) return entry._historyRestoreTask;
        this.flushAppend(entry);
        const scope = this.host._debugSamplingScope(entry.watchKey);
        const revision = entry.historyRevision || 0;
        const signature = entry.historySignature;
        const current = () =>
            (!recoveryToken || recoveryToken.active) &&
            !this.host._chartHistory.disposed &&
            !this.host._shutdownPromise &&
            [...this.host._livePanels.values()].includes(entry) &&
            scope === this.host._debugSamplingScope(entry.watchKey) &&
            revision === (entry.historyRevision || 0) &&
            signature === entry.historySignature;
        let restoredThrough = -Infinity;
        const task = (async () => {
            await this.flushPending();
            if (!current()) return;
            const source = await this.host._samplingArchive.historySource(scope);
            if (!current()) return;
            await this.host._chartHistory.request("restore", [{ ...source, names }]);
            if (!current()) return;
            // One bounded catch-up pass includes samples archived during the first scan.
            const catchup = await this.host._samplingArchive.historySource(scope);
            if (!current()) return;
            if (catchup.generation !== source.generation || catchup.dataPath !== source.dataPath) return;
            if (catchup.cutoff > source.cutoff)
                await this.host._chartHistory.request("restore", [{ ...catchup, names, fromOffset: source.cutoff }]);
            if (!current()) return;
            restoredThrough = catchup.lastTimestampMs;
            const status = await this.host._chartHistory.request("status", [scope]);
            if (current()) {
                if (status.limited) this.warnLimited();
                entry.post({ type: "chartHistoryStatus", ...status, historyRevision: revision });
            }
        })()
            .catch((error) => {
                if (error.code !== "CHART_HISTORY_RESTORE_CANCELLED") throw error;
            })
            .finally(async () => {
                if (entry._historyRestoreTask !== task) return;
                entry._historyRestoreTask = null;
                if (!current()) return;
                entry._historyRecoveryReady = true;
                const gapTick = entry._historyRestoreGapTick;
                entry._historyRestoreGapTick = null;
                // Partial restores also leave other channels' skipped samples missing.
                if (Number.isFinite(gapTick) && (names || gapTick > restoredThrough)) {
                    const status = await this.host._chartHistory.request("markLimited", [scope, gapTick]);
                    if (current()) {
                        if (status.limited) this.warnLimited();
                        entry.post({ type: "chartHistoryStatus", ...status, historyRevision: revision });
                    }
                }
            });
        entry._historyRestoreTask = task;
        entry._historyRestoreToken = recoveryToken;
        return task;
    }
    recover() {
        if (this.recovery) return this.recovery;
        if (!this.host._chartHistory?.failed || this.host._chartHistory.disposed || this.host._shutdownPromise)
            return Promise.resolve();
        const task = (async () => {
            let error = this.host._chartHistory.failed;
            // At most three restarts per run/clear, including recurring failures after a successful recovery.
            while ((this.recoveryAttempts || 0) < 3) {
                const attempt = (this.recoveryAttempts = (this.recoveryAttempts || 0) + 1);
                const delays = this.recoveryDelaysMs || CHART_HISTORY_RECOVERY_DELAYS_MS;
                await new Promise((resolve) => setTimeout(resolve, delays[attempt - 1]));
                if (this.host._chartHistory.disposed || this.host._shutdownPromise) return;
                let timer;
                const token = { active: true };
                try {
                    await Promise.race([
                        (async () => {
                            for (const entry of this.host._livePanels.values()) entry._historyRecoveryReady = false;
                            await this.flushPending();
                            await this.host._chartHistory.restart();
                            if (!token.active) return;
                            for (const entry of this.host._livePanels.values()) {
                                if (!token.active) return;
                                entry.historyRevision = (entry.historyRevision || 0) + 1;
                                entry.post({ type: "debugSessionChanged", historyRevision: entry.historyRevision });
                                const scope = this.host._debugSamplingScope(entry.watchKey);
                                await this.host._chartHistory.request("configure", [
                                    scope,
                                    entry.historyItems || this.host._scalarWatchList(entry.watchKey),
                                    this.host._samplingArchive.generations?.get(scope) || 0
                                ]);
                                if (!token.active) return;
                                if (entry.historyViewportNames?.length)
                                    await this.host._chartHistory.request("touchViewport", [
                                        scope,
                                        entry.historyViewportNames
                                    ]);
                                if (!token.active) return;
                                await this.restore(entry, undefined, token);
                            }
                            if (this.host._chartHistory.failed) throw this.host._chartHistory.failed;
                        })(),
                        new Promise((resolve, reject) => {
                            timer = setTimeout(() => {
                                token.active = false;
                                reject(new Error("History recovery timed out"));
                            }, 30000);
                        })
                    ]);
                    return;
                } catch (failure) {
                    error = failure;
                    token.active = false;
                    for (const entry of this.host._livePanels.values())
                        if (entry._historyRestoreToken === token) entry._historyRestoreTask = null;
                    this.host._chartHistory.fail(failure);
                } finally {
                    clearTimeout(timer);
                }
            }
            if (!this.recoveryErrorWarned) {
                this.recoveryErrorWarned = true;
                this.host._postLive({
                    type: "liveError",
                    ...toUiError(
                        Object.assign(new Error(this.host._t("lw.historyRecoveryFailed")), {
                            i18nKey: "lw.historyRecoveryFailed",
                            details: { cause: serializeError(error) }
                        })
                    )
                });
            }
        })().finally(() => {
            if (this.recovery === task) this.recovery = null;
        });
        this.recovery = task;
        return task;
    }
}

module.exports = { ChartHistoryFeed };
