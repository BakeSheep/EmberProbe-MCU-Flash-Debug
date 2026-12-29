"use strict";
const os = require("os");
const path = require("path");
const { CACHE_KEYS } = require("../cacheKeys");
const { toUiError } = require("../services/errorEnvelope");
const { appendMissingWatchItems } = require("../services/watchListStore");
const { displayWarnings } = require("../webview/elfDiagnostics");
const { SHARED_ROUTES, isWebviewMessage, routeFor } = require("./webviewRoutes");

const fftCsv = require("../webview/liveWatch/fftCsv");
const { csvHeaderField, writeSpectrumCsv } = require("../services/samplingArchive");
const { normalizeFftOptions, validateFftRange } = require("../webview/liveWatch/fftEngine");

// Requests the chart answers from its history worker, each with a "<type>Result" reply.
const CHART_HISTORY_REQUESTS = new Set(["chartViewport", "chartFft", "chartFreeze", "chartResume"]);

function publishStyles(host, styles) {
    for (const target of host._livePanels.values()) target.post({ type: "seriesStyles", styles });
}

async function manageSeriesStyles({ host, vscode, watchKey }) {
    const store = host._seriesStyleStore;
    const snapshot = store.styles;
    const names = Object.keys(snapshot);
    if (!names.length) return vscode.window.showInformationMessage(host._t("lw.noStyles"));
    const displayNames = host._displayNamesForSeries(watchKey, names);
    const choices = names.map((name) => {
        const style = snapshot[name];
        const label = displayNames.get(name) || name;
        return {
            name,
            label,
            detail: label !== name ? name : undefined,
            description: [style.color, style.line && host._t("lw.line." + style.line)].filter(Boolean).join(" · ")
        };
    });
    const selected = await vscode.window.showQuickPick(choices, {
        canPickMany: true,
        matchOnDetail: true,
        placeHolder: host._t("lw.pickStyles")
    });
    if (!selected?.length) return;
    const selectedNames = selected.map((item) => item.name);
    publishStyles(host, await store.reset(selectedNames, snapshot));
}

async function ready({ host, entry, post, watchKey }) {
    entry.ready = true;
    post({ type: "seriesStyles", styles: host._seriesStyleStore.styles });
    post(host._chartBackgroundState());
    host.chartBackground().ready(entry);
    post(host._sampling.unlimitedState());
    post(host._sampling.pointerState());
    post(host._sampling.samplingSpeedState());
    if (Number.isFinite(host._sampling.frequencyHz))
        post({ type: "liveFrequency", frequencyHz: host._sampling.frequencyHz, intervalMs: host._sampling.intervalMs });
    const budget = host._samplingArchiveBudget?.();
    if (budget) post({ type: "archiveBudget", archive: budget });
    post({ type: "chartHistoryReady", historyRevision: entry.historyRevision || 0 });
    post({ type: "curveVisibility", hidden: host._curveVisibility(watchKey) });
    host._syncGraphTarget(entry);
    if (host._sampling.session) {
        const active = host._sampling.activeReadPlan();
        if (active.length) host._sampling.applySamplingPlan(host._sampling.session, active);
    }
    if (host._chartHistory) {
        const scope = host._debugSamplingScope(watchKey);
        const revision = entry.historyRevision || 0;
        host._historyFeed.flushAppend(entry);
        const status = await host._chartHistory.request("status", [scope]);
        if (scope === host._debugSamplingScope(watchKey) && revision === (entry.historyRevision || 0))
            post({ type: "chartHistoryStatus", ...status, historyRevision: revision });
    }
}

async function importVariables({ host, post }, message) {
    const wasLoading = !!host._elfService.resolveSymbols || !host._elfView.version(host._elfService.cache);
    const result = await host._elfService.load();
    if (wasLoading || message.version === host._elfView.version(result))
        post({ type: "variablesListDone", version: host._elfView.version(result), warnings: displayWarnings(result) });
    else host._elfView.sendSnapshot(post, "variablesList");
}

async function importSidebarWatch({ host, post, watchKey }, message) {
    const saved = host._scalarWatchList(watchKey);
    const current = appendMissingWatchItems(message.items, saved);
    const sidebarItems = host._scalarWatchList(CACHE_KEYS.sidebarWatchList);
    const merged = appendMissingWatchItems(current, sidebarItems);
    if (JSON.stringify(merged) !== JSON.stringify(saved)) await host._saveWatchList(watchKey, merged);
    post({ type: "sidebarImportResult", added: merged.length - current.length, sourceCount: sidebarItems.length });
}

function watchedHistoryNames({ host, entry, watchKey }, message) {
    const watched = new Set((entry.historyItems || host._scalarWatchList(watchKey)).map((item) => item.name));
    return Array.isArray(message.names) ? message.names.filter((name) => watched.has(name)) : [];
}

let nextFftCancelId = 0;

async function queryHistory(context, message, scope, method, args, extraArgs = []) {
    const { host, entry } = context;
    const names = watchedHistoryNames(context, message);
    const previousNames = new Set(entry.historyViewportNames || []);
    if (method === "viewport" && !message.snapshotId) entry.historyViewportNames = names;
    const request = [scope, names, ...args];
    const result = await host._chartHistory.request(method, [...request, message.snapshotId, ...extraArgs]);
    const restoreNames = (result.evictedNames || []).filter((name) => !previousNames.has(name));
    if (message.snapshotId || !restoreNames.length || host._historyFeed.recovery) return result;
    await host._historyFeed.restore(entry, restoreNames);
    return host._chartHistory.request(method, extraArgs.length ? [...request, undefined, ...extraArgs] : request);
}

function postHistoryResult({ host, entry, post, watchKey }, message, scope, revision, result) {
    if (scope === host._debugSamplingScope(watchKey) && revision === (entry.historyRevision || 0))
        post({
            type: message.type + "Result",
            ...result,
            requestId: message.requestId,
            historyRevision: revision,
            snapshotId: result?.snapshotId || message.snapshotId
        });
}

async function chartHistoryRequest(context, message) {
    const { host, entry, watchKey } = context;
    if (!host._chartHistory) return;
    if ((message.historyRevision || 0) !== (entry.historyRevision || 0)) return;
    const scope = host._debugSamplingScope(watchKey);
    const revision = entry.historyRevision || 0;
    host._historyFeed.flushAppend(entry);
    if (message.type === "chartFft") {
        let result;
        try {
            const options = normalizeFftOptions(message.options);
            validateFftRange(message.range, options.sourceMode);
            if (!entry._fftCancelKey) entry._fftCancelKey = "panel:" + ++nextFftCancelId;
            result = await queryHistory(
                context,
                message,
                scope,
                "fft",
                [message.range, options],
                [entry._fftCancelKey]
            );
        } catch (error) {
            if (error?.code === "CHART_FFT_SUPERSEDED") return;
            result = { error: error.message };
        }
        postHistoryResult(context, message, scope, revision, result);
        return;
    }
    const result =
        message.type === "chartViewport"
            ? await queryHistory(context, message, scope, "viewport", [message.range, message.width])
            : await host._chartHistory.request(message.type === "chartFreeze" ? "freeze" : "resume", [scope]);
    postHistoryResult(context, message, scope, revision, result);
}

// Treats webview input as a file name, never as a relative or absolute path; anything else gets a timestamped name.
function csvExportFileName(requested, now = new Date(), spectrum = false) {
    const pad = (n) => String(n).padStart(2, "0");
    const defaultName = `emberprobe-${spectrum ? "fft" : "live"}-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.csv`;
    const name = typeof requested === "string" ? requested.trim().replace(/\.csv$/i, "") : "";
    return name &&
        name.length <= 180 &&
        !/[<>:"/\\|?*\u0000-\u001f]/.test(name) &&
        !/[. ]$/.test(name) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
        ? name + ".csv"
        : defaultName;
}

async function exportCsv({ host, entry, post, watchKey, vscode }, message) {
    const archiveScope = host._debugSamplingScope(watchKey);
    const historyRevision = entry.historyRevision || 0;
    try {
        const spectrum = message.spectrum === undefined ? null : fftCsv.prepare(message.spectrum, csvHeaderField);
        const displayNames = spectrum
            ? null
            : host._displayNamesForSeries(
                  watchKey,
                  Array.isArray(message.names) && message.names.length
                      ? message.names
                      : host._samplingArchive.status(archiveScope).variables
              );
        const name = csvExportFileName(message.fileName, new Date(), !!spectrum);
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
        const target = await vscode.window.showSaveDialog({
            defaultUri: folder
                ? vscode.Uri.joinPath(folder, name)
                : vscode.Uri.joinPath(vscode.Uri.file(os.homedir()), name),
            filters: { CSV: ["csv"] }
        });
        if (!target) {
            post({ type: "exportCsvResult", ok: false, cancelled: true });
            return;
        }
        if (
            entry.disposed ||
            archiveScope !== host._debugSamplingScope(watchKey) ||
            historyRevision !== (entry.historyRevision || 0) ||
            (message.historyRevision !== undefined && message.historyRevision !== historyRevision)
        )
            throw new Error("History changed before export");
        const result = spectrum
            ? await writeSpectrumCsv(target.fsPath, spectrum)
            : await host._exportArchiveCsvWithProgress(post, {
                  scope: archiveScope,
                  outputPath: target.fsPath,
                  names: message.names,
                  displayNames,
                  fromMs: message.fromMs,
                  toMs: message.toMs
              });
        // The panel's notice offers "reveal in folder" for the file it just wrote.
        entry._lastCsvExport = target;
        post({
            type: "exportCsvResult",
            ok: true,
            file: path.basename(target.fsPath),
            seriesCount: result.seriesCount,
            rowCount: result.rows
        });
    } catch (error) {
        if (error.code === "CSV_EXPORT_CANCELLED")
            post({ type: "exportCsvResult", ok: false, cancelled: true, aborted: true });
        else post({ type: "exportCsvResult", ok: false, message: error.message });
    }
}

const LIVE_PANEL_ROUTES = {
    ...SHARED_ROUTES,
    ready,
    importVariables,
    importSidebarWatch,
    clearSamplingHistory: ({ host, entry }, message) =>
        host._historyFeed.clear(entry, Number.isSafeInteger(message.historyRevision) ? message.historyRevision : 0),
    ...Object.fromEntries([...CHART_HISTORY_REQUESTS].map((type) => [type, chartHistoryRequest])),
    exportCsv,
    selectChartBackgroundIcon: ({ host, entry }) => host.chartBackground().select(entry),
    setChartBackgroundEnabled: ({ host }, message) => host.chartBackground().setEnabled(message.enabled),
    chartBackgroundIconImported: ({ host, entry }, message) => host.chartBackground().imported(entry, message),
    saveCurveVisibility: ({ host, watchKey }, message) => host._saveCurveVisibility(watchKey, message.hidden),
    setPointerExpandedOnly: async ({ host, post }, message) => {
        try {
            await host._sampling.setPointerExpandedOnly(message.enabled);
        } finally {
            post(host._sampling.pointerState());
        }
    },
    setSamplingSpeed: async ({ host, post }, message) => {
        try {
            await host._sampling.setSamplingSpeed(message);
        } finally {
            post(host._sampling.samplingSpeedState());
        }
    },
    setSeriesStyle: async ({ host }, message) => {
        publishStyles(host, await host._seriesStyleStore.update(message.name, message.style, message.field));
    },
    resetSeriesStyle: async ({ host }, message) => {
        publishStyles(host, await host._seriesStyleStore.reset([message.name]));
    },
    manageSeriesStyles,
    resolveVariable: ({ host, post }, message) => host._resolveLiveVariable(message, post),
    saveWatch: ({ host, watchKey }, message) => host._saveWatchList(watchKey, message.items || []),
    start: async ({ host, watchKey }, message) => {
        await host._saveWatchList(watchKey, message.items || []);
        if (message.frequencyHz !== undefined) await host._sampling.saveFrequency(message.frequencyHz);
        await host._sampling.start(message.items || [], host._sampling.intervalMs, "graph");
    },
    stop: ({ host }) => {
        if (host._agentOps.readRunning) host._agentOps.stopReadIfRunning();
        else host._sampling.stop({ variablesOnly: true });
    },
    setInterval: ({ host }, message) => host._sampling.setIntervalMs(message.intervalMs),
    setFrequency: ({ host }, message) => host._sampling.saveFrequency(message.frequencyHz),
    setUnlimitedSampling: async ({ host, post }, message) => {
        try {
            await host._sampling.setUnlimited(message.enabled);
        } finally {
            // Resynchronise the toggle even when the request was rejected.
            post(host._sampling.unlimitedState());
        }
    },
    samplingArchiveInfo: ({ host, entry, post, watchKey }, message) => {
        const history = host._historyFeed.archiveStatus(entry);
        post({
            type: "samplingArchiveInfo",
            historyRevision: message.historyRevision,
            openExport: message.openExport === true,
            ...history,
            displayNames: Object.fromEntries(host._displayNamesForSeries(watchKey, history.variables))
        });
    },
    revealCsvExport: ({ entry, vscode }) => {
        if (entry._lastCsvExport) vscode.commands.executeCommand("revealFileInOS", entry._lastCsvExport);
    }
};

// The message handler of one chart panel. Messages wait until the panel's identity is stored; one naming another
// panel is refused, and a failed one comes back to the panel as liveError.
function createLivePanelHandler(host, entry, vscode) {
    const page = { host, entry, vscode, post: entry.post, watchKey: entry.watchKey };
    return async (message) => {
        if (!isWebviewMessage(message)) return;
        try {
            if (entry.initializing) await entry.initialized;
            if (entry.disposed) return;
            if (entry.initializationError) throw entry.initializationError;
            if (message.panelId !== undefined && Number(message.panelId) !== entry.panelId) {
                throw Object.assign(new Error("Live panel identity mismatch"), { code: "INVALID_PANEL_ID" });
            }
            const route = routeFor(LIVE_PANEL_ROUTES, message);
            if (route) await route(page, message);
        } catch (error) {
            if (CHART_HISTORY_REQUESTS.has(message.type)) {
                if (host._chartHistory?.failed || host._historyFeed.recovery) return;
                page.post({
                    type: message.type + "Result",
                    requestId: message.requestId,
                    historyRevision: message.historyRevision,
                    error: error.message
                });
            }
            page.post({ type: "liveError", ...toUiError(error) });
        }
    };
}

module.exports = { LIVE_PANEL_ROUTES, createLivePanelHandler, csvExportFileName };
