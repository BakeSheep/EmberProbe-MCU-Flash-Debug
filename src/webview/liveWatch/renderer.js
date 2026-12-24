"use strict";
var api = window.acquireVsCodeApi ? window.acquireVsCodeApi() : null,
    CFG = window.__CFG__;
const { fmtNum, isComposite } = EmberProbeValueTree;

function chartHistoryConfig() {
    const names = state.watch.filter((item) => !state.hidden[item.name] && !isComposite(item)).map((item) => item.name);
    var configKey = JSON.stringify([
        historyRevision,
        state.remoteHistory.snapshotId,
        names,
        state.watch.map(function (item) {
            return [item.name, item.type, item.address, item.bitOffset, item.bitSize];
        })
    ]);
    return { names: names, configKey: configKey };
}
function followingChartHistory() {
    return (
        !state.frozen && chartState.follow && !chartState.drag && !chartState.endpointDrag && !chartState.timelineDrag
    );
}
function smoothFollowEnabled(includePinned = false) {
    return (
        running &&
        !chartState.connectionLost &&
        !state.remoteHistory.operation &&
        followingChartHistory() &&
        (includePinned || !chartState.startPinned) &&
        !!chartState.x &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches !== true
    );
}
function resetFollowClock() {
    chartState.followClock = null;
    chartState.smoothFollowing = false;
}
// The display clock trails the committed data edge. Before a user interaction takes over the view, move a
// following view onto that edge (keeping its span) so follow/snap decisions compare against real bounds.
function settleFollowView() {
    if (chartState.followClock && chartState.follow && chartState.x && chartState.bounds) {
        var shift = chartState.bounds.max - chartState.x.max;
        if (shift > 0) chartState.x = { min: chartState.x.min + shift, max: chartState.bounds.max };
    }
    resetFollowClock();
}
function commitFollowClock(bounds) {
    if (!smoothFollowEnabled() || !chartHistoryBoundsValid(bounds)) {
        resetFollowClock();
        return;
    }
    var now = performance.now(),
        span =
            $("timeWindow").value === "custom" ? VP.span(chartState.x) : Math.max(1, parseInt(windowPreset, 10) * 1000),
        key = chartHistoryConfig().configKey;
    // A preset has a fixed duration even when retained history is still shorter at sampling startup.
    chartState.x = { min: chartState.x.max - span, max: chartState.x.max };
    viewportController.commitFollow(bounds, span, key, now);
    chartState.smoothCommit = (chartState.smoothCommit || 0) + 1;
    advanceFollowClock(now);
}
function advanceFollowClock(now) {
    var clock = chartState.followClock;
    if (
        !smoothFollowEnabled() ||
        !clock ||
        clock.key !== chartHistoryConfig().configKey ||
        Math.abs(clock.span - VP.span(chartState.x)) > 0.001
    ) {
        resetFollowClock();
        return false;
    }
    var next = VP.advanceFollowClock(clock, now);
    chartState.smoothFollowing = true;
    if (chartState.x.min === next.min && chartState.x.max === next.max) return false;
    chartState.x = next;
    return true;
}
// Freeze/resume keep the drawn views until replacements arrive; only outstanding requests are dropped.
function cancelChartHistoryRequests() {
    resetFollowClock();
    state.remoteHistory.inFlight =
        state.remoteHistory.pending =
        state.remoteHistory.target =
        state.remoteHistory.failed =
            null;
    state.remoteHistory.overviewDueAt = null;
    state.remoteHistory.refreshAt = Infinity;
    state.remoteHistory.lastOverviewRequest = -Infinity;
    state.remoteHistory.lastDetailRequest = -Infinity;
}
function resetChartHistoryViews() {
    state.remoteHistory.view = state.remoteHistory.overview = state.remoteHistory.composed = null;
    cancelChartHistoryRequests();
}
function chartHistoryBoundsValid(bounds) {
    return bounds && Number.isFinite(bounds.min) && Number.isFinite(bounds.max) && bounds.max >= bounds.min;
}
var I18N = window.__I18N__ || { zh: {}, en: {} };
var LANG = window.__LANG__ === "en" ? "en" : "zh";
function t(k, p) {
    return window.EmberProbeRuntime.translate(I18N, LANG, k, p);
}
var statusMsg = { key: "lw.ready" };

var samplingBytesPerSecond = 0;
// Disk archive budget lives in samplingSpeedControl; liveErrorCode tracks the current live error banner.
var liveErrorCode = null;
function rateText(hz, bytesPerSecond) {
    if (Number.isFinite(bytesPerSecond)) samplingBytesPerSecond = Math.max(0, bytesPerSecond);
    return samplingSpeedControl.formatRateText(hz, samplingBytesPerSecond, running);
}

var TYPES = window.EmberProbeRuntime.SUPPORTED_TYPES,
    Styles = window.EmberProbeSeriesStyles,
    Analysis = window.EmberProbeAnalysisState,
    Inspection = window.EmberProbeChartInspection,
    analysis = Analysis.create(),
    axisModes = {},
    controls;
var valueCells = Object.create(null),
    running = false,
    starting = false,
    norm = false,
    jitterBands = true,
    samplingOrigin = null,
    lastDraw = 0;
var MAX_ARR_SHOWN = 16;
var impWarnings = [],
    impError = "",
    impTypesReady = true,
    impLayoutPending = new Set(),
    // Scalar pointer symbols whose runtime type graph was requested to offer expansion.
    pointerLayoutWaiters = new Set(),
    impTypeChunks = 0;
// Watch list, ELF symbols, readings, curve and view settings; the value tree reads them too.
const state = {
    analysisListeners: new Set(),
    analysisViewport: null,
    remoteHistory: {
        // While following, render bounds advance with detail; liveStatus always tracks the latest event.
        status: null,
        liveStatus: null,
        view: null,
        overview: null,
        composed: null,
        snapshotId: null,
        nextId: 0,
        inFlight: null,
        pending: null,
        target: null,
        overviewDueAt: null,
        refreshAt: Infinity,
        lastOverviewRequest: -Infinity,
        lastDetailRequest: -Infinity,
        operation: null,
        lastRequest: -Infinity
    },
    watch: [],
    latest: Object.create(null),
    latestText: Object.create(null),
    latestEnum: Object.create(null),
    latestPointer: Object.create(null),
    hidden: Object.create(null),
    seriesStyles: Object.create(null),
    curveStyles: Object.create(null),
    expanded: Object.create(null),
    rawMembers: Object.create(null),
    numberBases: Object.create(null),
    dispSpec: Object.create(null),
    // Elements shown per static array path once "show more" was used.
    arrayShown: Object.create(null),
    frozen: false,
    allSymbols: [],
    dirty: true,
    version: "",
    generation: null,
    importExpanded: Object.create(null),
    importPicks: new Map(),
    symbols: new Map()
};
const historyViewport = EmberProbeChartHistoryViewport.create({
    state,
    configFor: chartHistoryConfig,
    following: followingChartHistory,
    validBounds: chartHistoryBoundsValid,
    clearPending: () => historyClearPending,
    historyRevision: () => historyRevision,
    now: () => performance.now(),
    post,
    isComposite,
    lowerBound: Inspection.lowerBound
});
var requestChartViewport = historyViewport.request;
var dispatchChartViewport = historyViewport.dispatch;
// The value panel shows its cards in two columns from this width on.
var PANEL_COLUMNS_WIDTH = 480;
var saved = api && api.getState ? api.getState() : null,
    // Two-column layout: each top-level card keeps the column it was placed in (0 or 1).
    cardColumns = Object.assign(Object.create(null), saved && saved.cardColumns),
    windowPreset = saved && saved.timeWindow && saved.timeWindow !== "custom" ? String(saved.timeWindow) : "30";
if (saved && saved.hidden) state.hidden = saved.hidden;
const panelLayout = EmberProbePanelLayout.create({
    $,
    t: (key, params) => t(key, params),
    saved,
    save: () => saveUi(),
    arrange: () => arrangeVariableCards(),
    changed: () => {
        viewportController?.invalidateCanvas();
        state.dirty = true;
    }
});
if (saved && typeof saved.norm === "boolean") norm = saved.norm;
if (saved && typeof saved.jitterBands === "boolean") jitterBands = saved.jitterBands;
if (saved && saved.expanded) state.expanded = saved.expanded;
if (saved && saved.rawMembers) state.rawMembers = saved.rawMembers;
if (saved && saved.numberBases)
    Object.entries(saved.numberBases).forEach(function ([name, radix]) {
        if ([2, 16].includes(radix)) state.numberBases[name] = radix;
    });
if (saved && saved.dispSpec) state.dispSpec = saved.dispSpec;
if (saved && saved.arrayShown) state.arrayShown = saved.arrayShown;
// State saved before pointer curves defaulted to hidden lacks the marker written by saveUi.
var legacyPointerCurves = !!(saved && saved.hidden) && !saved.pointerCurveDefaults;
const seriesGain = EmberProbeSeriesGain.create(state);
const valueTree = EmberProbeValueTree.create({
    t: (key, params) => t(key, params),
    classes: {
        row: "member-row",
        name: "member-name",
        type: "member-type",
        value: "member-value",
        nest: "comp-nest",
        head: "comp-head",
        arrow: "comp-arrow",
        headName: "comp-name",
        headType: "comp-type",
        members: "comp-members",
        note: "comp-note"
    },
    state,
    radix: (name) => state.numberBases[name] || 10,
    formatValue: seriesGain.format,
    savedPointers: saved && { pointers: saved.lastPointers, version: saved.lastPointersVersion },
    displayName: (path, item) => displayNameFor(item || { name: path }),
    save: () => saveUi(),
    rerender: () => renderVars(),
    rerenderPicker: () => {
        if (importDialog.isOpen()) renderImport();
    },
    post: (message) => post(message),
    copy: (text) => api?.postMessage({ type: "copyText", text }),
    layoutExpansion: () => layoutExpansionUi,
    requestPointerLayout: (name) => {
        if (!state.version) return;
        pointerLayoutWaiters.add(name);
        importPicker.requestLayout({ name });
    },
    togglePointee: (entry) => togglePointee(entry),
    // A member row's swatch adds the member to the chart or switches its curve.
    decorateLeaf: (row, name, leaf) => {
        const index = state.watch.findIndex((item) => item.name === leaf.path);
        const swatch = document.createElement("span");
        swatch.className = "member-swatch" + (index < 0 || state.hidden[leaf.path] ? " off" : "");
        if (index >= 0) swatch.style.background = colorFor(index);
        swatch.title = index >= 0 ? t(state.hidden[leaf.path] ? "lw.showCurve" : "lw.hideCurve") : t("lw.addToChart");
        if (controls && index >= 0) controls.decorate(row, leaf.path, swatch);
        return createCurveToggle(swatch, name, function () {
            // A placeholder row has no address yet: it can be added once samples arrive, but a curve
            // already in the chart can be switched off right away.
            if (!leaf.node?.placeholder || state.watch.some((item) => item.name === leaf.path))
                toggleLeafInChart(leaf.path, leaf.address, leaf.watchType, leaf.node);
        });
    },
    scalarCell: (cell, name) => {
        valueCells[name] = cell;
    }
});
const valueRefresh = EmberProbeValueTree.createThrottle(50, () => updateValues());

function $(id) {
    return document.getElementById(id);
}
function colorFor(i) {
    return styleFor(typeof i === "string" ? i : state.watch[i]?.name || String(i)).color;
}
function styleFor(name) {
    return state.curveStyles[name] || state.seriesStyles[name] || Styles.preview;
}
function toggleCurve(name) {
    analysis.previousHidden = analysis.focused = null;
    state.hidden[name] = !state.hidden[name];
    if (chartState.heldFitX && chartState.autoY) chartState.fitRequested = true;
    chartState.fastDirty = true;
    saveUi();
    renderVars();
    notifyAnalysis("visibility");
}
function fmtAddr(a) {
    return "0x" + (Number(a) >>> 0).toString(16).toUpperCase();
}
var historyRevision = 0,
    historyClearPending = false;
function defType(size) {
    return window.EmberProbeRuntime.defaultType(size);
}
const layoutExpansionUi = EmberProbeRuntime.createLayoutExpansionUi({
    post,
    version: () => state.version,
    generation: () => state.generation,
    symbol: (path) => valueTree.layoutSymbol(path),
    displayName: (path) => displayNameFor({ name: path }),
    changed: (name) => {
        for (const item of state.watch) {
            const symbol = state.symbols.get(item.name);
            if (
                symbol?.compositeLayout &&
                symbol.compositeLayout.expansionGeneration === item.compositeLayout?.expansionGeneration
            ) {
                item.layoutExpansions = symbol?.layoutExpansions;
                item.layoutExpansionGeneration = symbol?.layoutExpansionGeneration;
            }
        }
        importPicker.invalidate(name);
        if (importDialog.isOpen()) renderImport();
        if (valueTree.hasWatchedBase(name)) renderVars();
    }
});
function post(m) {
    if (api) {
        m.panelId = CFG.panelId;
        api.postMessage(m);
    }
}
function saveWatch() {
    valueTree.syncRuntimeExpansions();
    post({ type: "saveWatch", items: state.watch });
    notifyAnalysis("config");
}
// The host keeps each chart's curve visibility so a panel reopened after a restart restores it.
// Nothing is sent before the host's copy arrives, so a fresh view cannot overwrite it.
var curveVisibilityLoaded = false,
    sentCurveVisibility = null;
function saveUi() {
    var curves = analysis.previousHidden || state.hidden;
    if (curveVisibilityLoaded) {
        var key = JSON.stringify(curves);
        if (key !== sentCurveVisibility) {
            sentCurveVisibility = key;
            post({ type: "saveCurveVisibility", hidden: curves });
        }
    }
    if (api && api.setState)
        api.setState({
            panelId: CFG.panelId,
            fft: fftController.saved(),
            pageZoom: state.pageZoom?.factor ?? 1,
            watchKey: CFG.watchKey,
            hidden: curves,
            expanded: state.expanded,
            rawMembers: state.rawMembers,
            numberBases: state.numberBases,
            dispSpec: state.dispSpec,
            arrayShown: state.arrayShown,
            lastPointers: valueTree.pointers.saved().pointers,
            lastPointersVersion: valueTree.pointers.saved().version,
            pointerCurveDefaults: true,
            timeWindow: windowPreset,
            ...panelLayout.saved(),
            cardColumns: cardColumns,
            impUserVarsOnly: importDialog.userOnly,
            norm: norm,
            jitterBands: jitterBands
        });
    valueTree.syncRuntimeExpansions();
}
// Pointer curves carry little information; they start hidden unless the user switched them on.
function hidePointerCurve(item) {
    if (item && item.isPointer && state.hidden[item.name] === undefined) state.hidden[item.name] = true;
}
// Notices live in the import and export dialogs, plus the variable-source picker.
var noticeAreas = {};
function noticeArea(id) {
    if (!noticeAreas[id] && $(id))
        noticeAreas[id] = window.EmberProbeNotice.createNoticeArea($(id), {
            t: t,
            onCopy: function (text) {
                post({ type: "copyText", text: text });
            },
            onAction: function (action) {
                if (action.message) post(action.message);
            }
        });
    return noticeAreas[id];
}
function panelNotice(id, notice) {
    if (id === "live" && !notice) liveErrorCode = null;
    var area = noticeArea("lwNotice");
    if (area) notice ? area.set(id, notice) : area.clear(id);
}
function exportNotice(key) {
    var area = noticeArea("exportWarn");
    if (area)
        key ? area.set("export", { level: "warning", text: { key: key }, dismissible: false }) : area.clear("export");
}
// The status dot shows sampling state; errors and warnings stay in the import dialog, by source id.
function renderStatus() {
    var txt = statusMsg.key ? t(statusMsg.key, statusMsg.params) : statusMsg.message != null ? statusMsg.message : "";
    $("status").textContent = txt;
    $("dot").className = "status-dot " + (running ? "on" : "");
    $("dot").title = txt;
    $("dot").setAttribute("aria-label", txt);
}
function setStatusKey(key, params, kind, id) {
    if (kind === "error" || kind === "warning")
        return panelNotice(id || "status", { level: kind, text: { key: key, params: params } });
    statusMsg = { key: key, params: params, kind: "" };
    renderStatus();
}
function setStatusMsg(m, kind, id) {
    if (kind === "error" || kind === "warning")
        return panelNotice(
            id || "status",
            kind === "error"
                ? window.EmberProbeNotice.hostNotice({ error: m })
                : { level: kind, text: m.key ? { key: m.key, params: m.params } : m.message }
        );
    statusMsg = { key: m && m.key, params: m && m.params, message: m && m.message, kind: "" };
    renderStatus();
}
function applyI18n() {
    var i, els;
    els = document.querySelectorAll("[data-i18n]");
    for (i = 0; i < els.length; i++) els[i].textContent = t(els[i].getAttribute("data-i18n"));
    els = document.querySelectorAll("[data-i18n-title]");
    for (i = 0; i < els.length; i++) els[i].title = t(els[i].getAttribute("data-i18n-title"));
    els = document.querySelectorAll("[data-i18n-ph]");
    for (i = 0; i < els.length; i++) els[i].placeholder = t(els[i].getAttribute("data-i18n-ph"));
    els = document.querySelectorAll("[data-i18n-aria]");
    for (i = 0; i < els.length; i++) els[i].setAttribute("aria-label", t(els[i].getAttribute("data-i18n-aria")));
    fftController.applyI18n();
    renderUnlimited();
}
function rerenderLive() {
    applyI18n();
    samplingSpeedControl.render();
    Object.keys(noticeAreas).forEach(function (id) {
        noticeAreas[id].relocalize();
    });
    renderElfDiagnostics();
    renderVars();
    if (importDialog.isOpen()) renderImport();
    variableEntry.refresh();
    updateRun();
    panelLayout.apply();
    $("freeze").textContent = state.frozen ? t("lw.resume") : t("lw.freeze");
    renderStatus();
    state.dirty = true;
}
function setLang(l) {
    LANG = l === "en" ? "en" : "zh";
    document.documentElement.lang = LANG === "zh" ? "zh-CN" : "en";
    rerenderLive();
}
function updateRun() {
    var b = $("run");
    b.disabled = starting;
    b.textContent = starting ? t("lw.starting") : running ? t("lw.stopSampling") : t("lw.startSampling");
}
function displayNameFor(item) {
    return EmberProbeRuntime.variableDisplayName(item, {
        get: function (name) {
            var symbol = state.symbols.get(name);
            if (symbol && symbol.displayName && symbol.displayName !== symbol.name) return symbol;
            return (
                state.watch.find(function (entry) {
                    return entry.name === name;
                }) || symbol
            );
        }
    });
}
function curveDisplayName(name) {
    return displayNameFor(
        state.watch.find(function (item) {
            return item.name === name;
        }) || { name: name }
    );
}
function addSymbol(sym, resolved = false) {
    if (
        !sym ||
        !sym.name ||
        state.watch.some(function (w) {
            return w.name === sym.name;
        })
    )
        return;
    if (
        !resolved &&
        state.version &&
        (!impTypesReady ||
            (sym.isComposite && !sym.compositeLayout && !sym.runtimeLayout) ||
            (sym.isReference && !EmberProbeRuntime.runtimeGraph(sym)))
    ) {
        post({ type: "resolveVariable", name: sym.name, version: state.version });
        return;
    }
    if (sym.isReference && !sym.runtimeSegments) {
        const entry = EmberProbeRuntime.runtimeWatchEntry(sym.name, sym);
        if (!entry) {
            setStatusMsg({ message: sym.unsupportedReason || t("lw.compositeNoLayout") }, "error", "layout");
            return;
        }
        sym = { ...sym, ...entry };
    }
    const entry = EmberProbeRuntime.symbolWatchEntry(sym, displayNameFor(sym));
    if (sym.isComposite) {
        if (!sym.compositeLayout && !sym.runtimeLayout) {
            setStatusMsg({ message: sym.unsupportedReason || t("lw.compositeNoLayout") }, "error", "layout");
            return;
        }
        var lay = sym.compositeLayout;
        var addComp = function (disp) {
            if (disp) state.dispSpec[sym.name] = disp;
            else delete state.dispSpec[sym.name];
            state.watch.push(entry);
            state.expanded[sym.name] = true;
            renderVars();
            saveWatch();
            saveUi();
            state.dirty = true;
        };
        if (lay?.kind === "array" && (Number(lay.totalElements) || 0) > MAX_ARR_SHOWN)
            showArraySelectDialog(sym, addComp);
        else addComp(null);
        return;
    }
    state.watch.push(entry);
    hidePointerCurve(sym);
    renderVars();
    saveWatch();
    saveUi();
    state.dirty = true;
}
function removeVar(name, members) {
    var rmv = state.watch.filter(function (w) {
        if (members) return valueTree.selectedWatchMember(w, members);
        return w.name === name || EmberProbeRuntime.isDescendantPath(w.name, name);
    });
    state.watch = state.watch.filter(function (w) {
        return rmv.indexOf(w) < 0;
    });
    if (
        rmv.some(function (w) {
            return w.name === analysis.focused;
        })
    )
        state.hidden = Analysis.restore(
            analysis,
            state.watch.map(function (w) {
                return w.name;
            })
        );
    rmv.forEach(function (w) {
        delete state.latest[w.name];
        delete state.latestText[w.name];
        delete state.latestEnum[w.name];
        delete state.latestPointer[w.name];
        delete state.hidden[w.name];
    });
    const removedPaths = members ? rmv.map((item) => item.name) : [name, ...rmv.map((item) => item.name)];
    valueTree.forgetPaths(
        [state.expanded, state.arrayShown, state.numberBases],
        removedPaths,
        members ? name : undefined
    );
    for (const removed of new Set(removedPaths)) {
        seriesGain.forget(removed);
        delete state.dispSpec[removed];
        delete state.rawMembers[removed];
        valueTree.pointers.forget(removed);
    }
    renderVars();
    saveWatch();
    saveUi();
    state.dirty = true;
}
function createCurveToggle(swatch, content, onClick) {
    var button = document.createElement("button");
    button.type = "button";
    button.className = "curve-toggle";
    button.title = swatch.title;
    button.setAttribute("aria-label", swatch.getAttribute("aria-label") || content.title + ": " + swatch.title);
    button.setAttribute(
        "aria-pressed",
        swatch.getAttribute("aria-pressed") || String(!swatch.classList.contains("off"))
    );
    swatch.setAttribute("aria-hidden", "true");
    button.onclick = function (event) {
        event.stopPropagation();
        onClick();
    };
    button.append(swatch, content);
    return button;
}
function renderVars() {
    samplingSpeedControl?.setWatchItems(state.watch);
    valueTree.reset();
    state.dirty = true;
    if (analysis.focused)
        state.watch.forEach(function (w) {
            state.hidden[w.name] = w.name !== analysis.focused;
        });
    state.curveStyles = Styles.active(
        state.seriesStyles,
        state.watch.filter((item) => !state.hidden[item.name] && !isComposite(item)).map((item) => item.name),
        state.curveStyles,
        state.watch.filter((item) => !isComposite(item)).map((item) => item.name)
    );
    var box = $("vars");
    box.textContent = "";
    variableCards = [];
    box.classList.remove("independent-columns");
    valueCells = Object.create(null);
    if (!state.watch.length) {
        $("count").textContent = "0";
        var empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = t("lw.varListEmpty");
        box.appendChild(empty);
        return;
    }
    valueTree.renderWatchRows(box, {
        scalar: renderScalarCard,
        composite: renderCompositeCard,
        decorate: EmberProbeCardReorder.decorate,
        dragKey: "lw.dragToReorder"
    });
    for (const [name, cell] of Object.entries(valueCells)) if (!cell.isConnected) delete valueCells[name];
    $("count").textContent = String(
        state.watch.filter(function (it) {
            return !valueTree.isLeafChild(it.name) && !valueTree.placed.has(it.name);
        }).length
    );
    variableCards = Array.from(box.children);
    arrangeVariableCards(true);
    if (varReorder) varReorder.refresh();
    valueTree.syncRuntimeExpansions();
}
var variableCards = [];
function inColumns() {
    return $("vars").classList.contains("independent-columns");
}
// Each column shows its cards in watch order, so moving a card in one column never moves the other's.
var varReorder = EmberProbeCardReorder.attach($("vars"), {
    order: function (name) {
        return variableCards
            .map(function (card) {
                return card.dataset.reorderKey;
            })
            .filter(function (key) {
                return key && (!inColumns() || cardColumns[key] === cardColumns[name]);
            });
    },
    zones: function () {
        return $("vars").querySelectorAll(".var-column");
    },
    onMove: function (name, target, after, zone) {
        var column = zone !== undefined ? Number(zone) : inColumns() ? cardColumns[target] : undefined;
        var moved = column !== undefined && cardColumns[name] !== column;
        if (moved) cardColumns[name] = column;
        var next =
            target === null
                ? state.watch
                : EmberProbeCardReorder.moveBlock(state.watch, name, target, after, valueTree.attachedWatchEntry);
        if (next === state.watch && !moved) return;
        var reordered = next !== state.watch;
        state.watch = next;
        renderVars();
        if (reordered) saveWatch();
        saveUi();
    },
    moveAcross: function (name, step) {
        var column = step < 0 ? 0 : 1;
        if (!inColumns() || cardColumns[name] === column) return;
        cardColumns[name] = column;
        renderVars();
        saveUi();
    }
});
// Saved columns are kept; new cards join the column holding fewer cards. Unkeyed nodes (notes,
// fallback pointee cards) follow the card before them.
function columnFor(card, counts, previous) {
    var key = card.dataset.reorderKey;
    if (!key) return previous;
    if (cardColumns[key] !== 0 && cardColumns[key] !== 1) cardColumns[key] = counts[1] < counts[0] ? 1 : 0;
    counts[cardColumns[key]]++;
    return cardColumns[key];
}
function arrangeVariableCards(force) {
    if (!variableCards.length) return;
    var box = $("vars");
    // A collapsed card has no width; keep its columns until it is shown again.
    var columns = panelLayout.collapsed
        ? box.classList.contains("independent-columns")
        : EmberProbePageZoom.rect($("valuePane")).width >= PANEL_COLUMNS_WIDTH;
    if (!force && columns === box.classList.contains("independent-columns")) return;
    var focused = document.activeElement;
    // The docked sidebar scrolls as a whole; the floating card scrolls only its list.
    var pane = $("valuePane"),
        paneScroll = pane.scrollTop,
        scrollTop = box.scrollTop;
    if (columns) {
        var stacks = [document.createElement("div"), document.createElement("div")];
        stacks.forEach(function (stack, index) {
            stack.className = "var-column";
            stack.dataset.reorderZone = String(index);
        });
        // Independent columns: expanding a tree or moving a card never moves cards in the other column.
        var counts = [0, 0],
            column = 0;
        variableCards.forEach(function (card) {
            column = columnFor(card, counts, column);
            stacks[column].appendChild(card);
        });
        box.replaceChildren(...stacks);
    } else {
        // Restore watch order, DOM focus order and the original nodes when the card is narrow.
        box.replaceChildren(...variableCards);
    }
    box.classList.toggle("independent-columns", columns);
    if (focused && focused !== document.activeElement && box.contains(focused)) focused.focus({ preventScroll: true });
    pane.scrollTop = paneScroll;
    box.scrollTop = scrollTop;
}
function renderScalarCard(item) {
    var idx = state.watch.indexOf(item);
    var card = document.createElement("div");
    card.className = "var-card";
    var sw = document.createElement("span");
    sw.className = "swatch" + (state.hidden[item.name] ? " off" : "");
    sw.style.background = colorFor(idx);
    sw.title = state.hidden[item.name] ? t("lw.showCurve") : t("lw.hideCurve");
    var main = document.createElement("span");
    main.className = "var-main";
    var name = document.createElement("span");
    name.className = "var-name";
    EmberProbeRuntime.renderVariableName(name, displayNameFor(item), item.name);
    name.title += " \u00b7 " + fmtAddr(item.address);
    var val = document.createElement("div");
    val.className = "var-value";
    val.addEventListener("click", function (event) {
        event.stopPropagation();
        if (api && val.textContent) api.postMessage({ type: "copyText", text: EmberProbeRuntime.copyValueText(val) });
    });
    valueCells[item.name] = val;
    main.append(name);
    const info = valueTree.displayInfo(item);
    if (info.isPointer || info.isReference) {
        const type = document.createElement("span");
        type.className = "member-type";
        type.textContent = info.typeName || item.type;
        type.title = type.textContent;
        main.appendChild(type);
    }
    if (controls) controls.decorate(card, item.name, sw);
    var rm = document.createElement("button");
    rm.className = "remove";
    rm.textContent = "×";
    rm.title = t("lw.removeVar");
    rm.setAttribute("aria-label", t("lw.removeVarName", { name: displayNameFor(item) }));
    rm.onclick = function () {
        removeVar(item.name);
    };
    var toggle = createCurveToggle(sw, main, function () {
        toggleCurve(item.name);
    });
    card.append(toggle, val, rm);
    const footer = EmberProbeRuntime.createVariableNotices(
        card,
        t,
        document.createElement("div"),
        (text) => api?.postMessage({ type: "copyText", text }),
        item.name
    );
    // The pointee is part of the variable's card, on a grid row below its value.
    const host = info.isPointer && valueTree.pointerPointee(card, item.name, displayNameFor(item), info);
    if (host) card.appendChild(host);
    card.appendChild(footer);
    EmberProbeRuntime.setValueCell(val, valueTree.scalarDisplay(item));
    return [card];
}
function updateValues() {
    const items = new Map(state.watch.map((entry) => [entry.name, entry]));
    Object.keys(valueCells).forEach(function (n) {
        const item = items.get(n);
        if (item) EmberProbeRuntime.setValueCell(valueCells[n], valueTree.scalarDisplay(item));
    });
    state.watch.forEach(function (it) {
        if (isComposite(it)) valueTree.updateComposite(it.name);
    });
}
function togglePointee(entry) {
    if (state.watch.some((item) => item.name === entry.name)) {
        removeVar(entry.name);
        return;
    }
    // Expanding inspects the target; a scalar target joins the chart only when its swatch is enabled.
    if (!entry.isComposite) state.hidden[entry.name] = true;
    addSymbol(entry, true);
    saveUi();
}

function renderCompositeCard(item, box) {
    var card = document.createElement("div");
    card.className = "var-card composite" + (valueTree.compositeOpen(item) ? " open" : "");
    var rm = document.createElement("button");
    rm.className = "remove";
    rm.textContent = "×";
    rm.title = t("lw.removeVar");
    rm.setAttribute("aria-label", t("lw.removeVarName", { name: valueTree.compositeTitle(item) }));
    rm.onclick = function (e) {
        e.stopPropagation();
        removeVar(item.name, item.selectedMembers);
    };
    var content = document.createElement("div");
    content.className = "comp-content";
    var head = document.createElement("div");
    head.className = "comp-head";
    var arrow = document.createElement("span");
    arrow.className = "comp-arrow" + (valueTree.compositeOpen(item) ? " open" : "");
    arrow.textContent = "\u25B6";
    var nm = document.createElement("span");
    nm.className = "comp-name";
    EmberProbeRuntime.renderVariableName(nm, valueTree.compositeTitle(item), item.name);
    var ty = document.createElement("span");
    ty.className = "comp-type";
    ty.textContent = valueTree.compositeType(item);
    ty.title = item.selectedMembers
        ? ty.textContent
        : (ty.textContent ? ty.textContent + " · " : "") + (Number(item.size) || 0) + "B · " + fmtAddr(item.address);
    head.append(arrow, nm, ty);
    var body = document.createElement("div");
    body.className = "comp-body";
    head.onclick = function () {
        const open = valueTree.toggleComposite(item, body);
        card.classList.toggle("open", open);
        arrow.classList.toggle("open", open);
        saveUi();
        state.dirty = true;
    };
    const footer = valueTree.renderCompositeBody(body, item, state.dispSpec[item.name]);
    if (controls && !item.selectedMembers) controls.decorate(card, item.name);
    content.append(head, body, footer);
    card.append(rm, content);
    box.appendChild(card);
    if (!item.selectedMembers) valueTree.updateComposite(item.name);
}
function addLeafWatch(path, address, watchType, node) {
    if (
        state.watch.some(function (w) {
            return w.name === path;
        })
    )
        return false;
    state.watch.push({
        name: path,
        address: Number(address) >>> 0,
        size: EmberProbeRuntime.typeByteLength(watchType),
        type: watchType,
        ...(node?.isPointer ? { isPointer: true, typeName: node.typeName, pointerTarget: node.pointerTarget } : {}),
        ...(node?.displayPath ? { displayName: node.displayPath } : {}),
        ...(node?.layoutExpanded ? { layoutExpanded: true, staticRuntimeStorage: node.staticRuntimeStorage } : {}),
        ...(node && Number.isInteger(node.bitSize) ? { bitSize: node.bitSize, bitOffset: node.bitOffset } : {})
    });
    return true;
}
function toggleLeafInChart(path, address, watchType, node) {
    var i = state.watch.findIndex(function (w) {
        return w.name === path;
    });
    if (i >= 0) {
        toggleCurve(path);
        return;
    } else {
        addLeafWatch(path, address, watchType, node);
    }
    renderVars();
    saveWatch();
    state.dirty = true;
}
function onCompositeSamples(samples) {
    if (historyClearPending) return;
    var refreshImport = false;
    const needsSample = importDialog.sampleFilter();
    (samples || []).forEach(function (s) {
        if (!s || !s.name) return;
        if (importPicker.sampleChanged(s.name, s.tree, needsSample(s.name))) refreshImport = true;
        state.latest[s.name] = s.tree;
        valueTree.treeSampled(s.name, s.tree);
    });
    if (refreshImport) renderImport();
    // A re-rendered tree can now show the pointer row of a pointee drawn as a stand-alone card,
    // or members that still have their own chart card.
    if (valueTree.needsWatchRerender()) renderVars();
    valueRefresh.schedule();
    state.dirty = true;
}

function start() {
    if (running || starting) return;
    if (!state.watch.length) {
        setStatusKey("lw.needVar", null, "warning", "start");
        return;
    }
    const frequencyHz = frequencyControl.startFrequency();
    starting = true;
    samplingSpeedControl.setRunning(running, starting);
    updateRun();
    setStatusKey("lw.starting");
    post({ type: "start", items: state.watch, frequencyHz: frequencyHz });
}
function stop() {
    if (!running && !starting) return;
    starting = false;
    samplingSpeedControl.setRunning(running, starting);
    post({ type: "stop" });
    setStatusKey("lw.stopping");
    updateRun();
}
function clearHistory(clearArchive = true, revision = historyRevision + 1) {
    historyRevision = revision;
    historyClearPending = clearArchive;
    state.remoteHistory.status = state.remoteHistory.liveStatus = null;
    resetChartHistoryViews();
    state.remoteHistory.operation = state.remoteHistory.snapshotId = null;
    exportDialog.clear();
    if (clearArchive) post({ type: "clearSamplingHistory", historyRevision: historyRevision });
    state.frozen = false;
    $("freeze").textContent = t("lw.freeze");
    Object.keys(state.latest).forEach(function (n) {
        state.latest[n] = null;
        state.latestText[n] = null;
        state.latestEnum[n] = null;
        delete state.latestPointer[n];
    });
    samplingOrigin = null;
    $("rate").textContent = rateText(0, 0);
    updateValues();
    resetChartView();
    state.dirty = true;
    notifyAnalysis("clear");
}
function syncHistoryRevision({ type, historyRevision: revision }) {
    if (!Number.isSafeInteger(revision) || revision < 0) {
        if (type !== "debugSessionChanged" || historyClearPending) return;
        revision = historyRevision + 1;
    }
    if (revision < historyRevision || (type === "chartHistoryReady" && historyClearPending)) return;
    if (type === "debugSessionChanged" && revision === historyRevision) return;
    if (type === "samplingHistoryCleared" && revision === historyRevision && historyClearPending)
        historyClearPending = false;
    else clearHistory(false, revision);
    post({ type: "samplingArchiveInfo", historyRevision });
}
const importDialog = EmberProbeImportDialog.create({
    $,
    t,
    state,
    saved,
    valueTree,
    displayNameFor,
    fmtAddr,
    defType,
    addSymbol,
    addLeafWatch,
    hidePointerCurve,
    renderVars,
    saveWatch,
    saveUi,
    renderElfDiagnostics,
    impLayoutPending,
    post,
    canRequestLayout: !!api,
    language: () => LANG,
    layoutExpansion: () => layoutExpansionUi,
    typesReady: () => impTypesReady
});
window.openImport = importDialog.openImport;
window.hideImport = importDialog.hideImport;
var { importPicker, renderImport, showArraySelectDialog } = importDialog;
const variableEntry = EmberProbeVariableEntry.create({
    $,
    state,
    post: (message) => post(message),
    add: (symbol) => addSymbol(symbol),
    displayName: (symbol) => displayNameFor(symbol),
    defType: (size) => defType(size),
    noticeArea: (id) => noticeArea(id)
});

function formatElapsed(ms) {
    var total = Math.max(0, Math.round((Number(ms) || 0) / 1000)),
        seconds = Math.floor(total % 60),
        minutes = Math.floor(total / 60) % 60,
        hours = Math.floor(total / 3600),
        two = function (v) {
            return String(v).padStart(2, "0");
        };
    return hours ? two(hours) + ":" + two(minutes) + ":" + two(seconds) : two(minutes) + ":" + two(seconds);
}
const exportDialog = EmberProbeExportDialog.create({
    $,
    t: (key, params) => t(key, params),
    state,
    post: (message) => post(message),
    notice: (key) => exportNotice(key),
    displayName: (name) => curveDisplayName(name),
    formatElapsed: (ms) => formatElapsed(ms),
    historyRevision: () => historyRevision,
    clearPending: () => historyClearPending
});
var VP = window.EmberChartViewport,
    canvas = $("chart"),
    ctx = canvas.getContext("2d"),
    chartStage = $("chartStage");
var historyLoading = document.createElement("div");
historyLoading.className = "chart-history-loading";
historyLoading.setAttribute("role", "status");
historyLoading.hidden = true;
chartStage.appendChild(historyLoading);
var chartState = {
    bounds: null,
    x: null,
    y: null,
    autoY: true,
    fitMode: "fill",
    windowValue: windowPreset,
    follow: true,
    startPinned: false,
    endpointDrag: null,
    pointer: null,
    drag: null,
    geometry: null,
    visibleKey: "[]",
    fastDirty: false
};
// Analyses read snapshots and invalidate their own work without owning the time chart.
var analysisContext = Object.freeze({
    getTimeRange: () => chartState.x && { ...chartState.x },
    getBounds: () => chartState.bounds && { ...chartState.bounds },
    getHistoryConfig: chartHistoryConfig,
    getGain: seriesGain.get,
    styleFor: (name) => ({ ...styleFor(name) }),
    displayName: curveDisplayName,
    getWatchItems: () => state.watch.map((item) => ({ ...item })),
    isFrozen: () => state.frozen,
    getSnapshotId: () => state.remoteHistory.snapshotId,
    getHistoryRevision: () => historyRevision,
    isRunning: () => running,
    isFollowing: () => chartState.follow,
    getThemeStyle: () => ({ ...viewportController.themeStyle() }),
    post: (message) => post({ ...message }),
    subscribe(listener) {
        if (typeof listener !== "function") throw new TypeError("Expected an analysis listener");
        state.analysisListeners.add(listener);
        return () => state.analysisListeners.delete(listener);
    }
});
var fftController = EmberProbeFftController.create(analysisContext, saved?.fft, t, saveUi);
function notifyAnalysis(reason) {
    for (const listener of state.analysisListeners) listener(reason);
}
// Gestures, history replies and smooth following converge on the same viewport at paint time.
function publishViewport() {
    if (!state.analysisListeners.size) return;
    const { x, bounds, follow } = chartState;
    const previous = state.analysisViewport;
    if (
        previous &&
        previous.min === x?.min &&
        previous.max === x?.max &&
        previous.start === bounds?.min &&
        previous.end === bounds?.max &&
        previous.follow === follow
    )
        return;
    state.analysisViewport = { min: x?.min, max: x?.max, start: bounds?.min, end: bounds?.max, follow };
    notifyAnalysis("viewport");
}
function resetChartView() {
    const hadView = !!(chartState.x || chartState.bounds);
    resetFollowClock();
    viewportController?.reset();
    chartState.heldFitX = null;
    chartState.acquisitionStopped = false;
    chartState.rangeStats = null;
    chartState.bounds = null;
    chartState.x = null;
    chartState.y = null;
    chartState.autoY = true;
    chartState.fitMode = "fill";
    chartState.follow = true;
    chartState.startPinned = false;
    chartState.endpointDrag = null;
    chartState.timelineDrag = false;
    chartState.pointer = null;
    chartState.drag = null;
    chartState.curveGeometry = null;
    chartState.prepared = null;
    chartState.hits = [];
    chartState.geometry = null;
    $("chartOverview").classList.add("disabled");
    state.analysisViewport = null;
    if (hadView) notifyAnalysis("reset");
}
function freezeChart() {
    if (state.remoteHistory.operation || state.frozen) return;
    if (!chartState.x) syncTimeBounds();
    viewportController.reset();
    viewportController.holdAxes();
    state.remoteHistory.operation = ++state.remoteHistory.nextId;
    state.dirty = true;
    chartState.fastDirty = true;
    post({ type: "chartFreeze", requestId: state.remoteHistory.operation, historyRevision: historyRevision });
}
function resumeChart() {
    viewportController.reset();
    resetFollowClock();
    $("freeze").textContent = t("lw.freeze");
    state.remoteHistory.operation = null;
    state.remoteHistory.snapshotId = null;
    state.remoteHistory.status = state.remoteHistory.liveStatus;
    cancelChartHistoryRequests();
    post({ type: "chartResume", requestId: ++state.remoteHistory.nextId, historyRevision: historyRevision });
    state.frozen = false;
    chartState.heldFitX = null;
    syncTimeBounds();
    applyWindowPreset(windowPreset);
    renderVars();
    notifyAnalysis("freeze");
    state.dirty = true;
    chartState.fastDirty = true;
}
function updateChartEmpty(series, hasBounds) {
    var empty = $("chartEmpty");
    if (empty.classList.contains("hidden")) return;
    empty.removeAttribute("data-i18n");
    var key = !state.watch.length
        ? "lw.varListEmpty"
        : state.watch.every(isComposite)
          ? "lw.chooseMembers"
          : state.watch.every(function (w) {
                  return isComposite(w) || state.hidden[w.name];
              })
            ? "lw.allHidden"
            : !hasBounds
              ? state.frozen
                  ? "lw.frozenNew"
                  : "lw.waitSamples"
              : "lw.rangeEmpty";
    empty.textContent = t(key);
    var button = document.createElement("button");
    button.type = "button";
    button.textContent = t(
        !state.watch.length
            ? "lw.importVars"
            : key === "lw.chooseMembers"
              ? "lw.expandMembers"
              : key === "lw.allHidden"
                ? "lw.showAll"
                : state.frozen
                  ? "lw.resume"
                  : hasBounds
                    ? "lw.fitTime"
                    : "lw.startSampling"
    );
    button.disabled = !hasBounds && running && !state.frozen && key !== "lw.allHidden" && key !== "lw.chooseMembers";
    button.onclick = function () {
        if (!state.watch.length) $("import").click();
        else if (key === "lw.chooseMembers") {
            state.watch.forEach(function (w) {
                state.expanded[w.name] = true;
            });
            panelLayout.expand();
            renderVars();
            saveUi();
        } else if (key === "lw.allHidden") chartAction("showAll");
        else if (state.frozen) resumeChart();
        else if (hasBounds) {
            chartState.x = { ...chartState.bounds };
            chartState.follow = true;
            state.dirty = true;
        } else $("run").click();
    };
    empty.appendChild(button);
}
var viewportController = EmberProbeChartViewportController.create({
    canvas,
    wrap: $("chartWrap"),
    document,
    window,
    stage: chartStage,
    chartState,
    state,
    resetFollowClock,
    applyWindowPreset,
    VP,
    clock: {
        now: function () {
            return performance.now();
        }
    },
    point: function (event) {
        return EmberProbePageZoom.point(event, canvas);
    },
    region: chartRegion,
    settle: settleFollowView,
    custom: setWindowCustom,
    follow: updateFollowFromView,
    minimumXSpan,
    saveUi,
    getWindow: function () {
        return { preset: windowPreset, value: chartState.windowValue };
    },
    setWindow: function (view) {
        windowPreset = view.preset;
        chartState.windowValue = view.value;
        $("timeWindow").querySelector("option[value=custom]").hidden = view.value !== "custom";
        $("timeWindow").value = view.value;
    }
});
const applyChartAction = EmberProbeChartControls.createActions({
    state,
    chartState,
    viewportController,
    analysis,
    gain: seriesGain,
    post,
    renderVars,
    saveUi,
    updateValues,
    saveWatch,
    removeVar,
    types: TYPES
});
function chartAction(action, value) {
    const gain = action === "gain" && analysisContext.getGain(value.name);
    applyChartAction(action, value);
    if (action === "gain" && gain !== seriesGain.get(value.name)) notifyAnalysis("gain");
    if (action === "style") notifyAnalysis("style");
    if (["showAll", "hideAll", "restore", "focus"].includes(action)) notifyAnalysis("visibility");
}
controls = window.EmberProbeChartControls.create({
    document: document,
    t: t,
    fmtNum: fmtNum,
    formatValue: function (name, point) {
        return point ? seriesGain.formatPoint(name, point, state.numberBases[name] || 10) : t("lw.noReading");
    },
    displayName: curveDisplayName,
    tooltipName: function (name) {
        return EmberProbeRuntime.shortVariableName(curveDisplayName(name));
    },
    time: formatChartTime,
    inspection: Inspection,
    change: chartAction,
    get: function () {
        return {
            chart: chartState,
            analysis: analysis,
            hidden: state.hidden,
            frozen: state.frozen,
            running: running,
            style: styleFor,
            watch: state.watch,
            types: TYPES,
            gain: seriesGain,
            radix: function (name) {
                return state.numberBases[name] || 10;
            },
            lang: LANG
        };
    }
});
canvas.addEventListener("click", function (e) {
    var point = EmberProbePageZoom.point(e, canvas);
    if (
        e.button !== 0 ||
        !viewportController.allowClick() ||
        !chartState.x ||
        $("chartEmpty").classList.contains("hidden") === false ||
        chartRegion(point.x, point.y) !== "plot" ||
        !chartState.curveGeometry
    )
        return;
    if (Inspection.hit(chartState.curveGeometry.value, point).length) freezeChart();
});
function chartData(range, width, config) {
    return historyViewport.compose(range, width, config);
}
function retainedTimeBounds() {
    return state.remoteHistory.status && state.remoteHistory.status.bounds;
}
function minimumXSpan() {
    return chartState.bounds ? Math.min(VP.span(chartState.bounds), 1) : 1;
}
function endTolerance(timeline) {
    var width = timeline ? $("chartTimeline").clientWidth : chartState.geometry?.pw;
    var range = timeline ? chartState.bounds : chartState.x;
    return range ? (VP.span(range) * 8) / Math.max(1, width || 1) : 0;
}
function setWindowCustom() {
    chartState.windowValue = "custom";
    var option = $("timeWindow").querySelector("option[value=custom]");
    option.hidden = false;
    $("timeWindow").value = "custom";
}
function applyWindowPreset(value) {
    resetFollowClock();
    if (value !== "custom") windowPreset = String(value);
    chartState.windowValue = windowPreset;
    var custom = $("timeWindow").querySelector("option[value=custom]");
    custom.hidden = true;
    $("timeWindow").value = windowPreset;
    if (!chartState.bounds) return;
    var end = chartState.bounds.max,
        seconds = parseInt(windowPreset, 10);
    chartState.x =
        windowPreset === "0"
            ? { min: chartState.bounds.min, max: end }
            : VP.clamp({ min: end - Math.max(1, seconds * 1000), max: end }, chartState.bounds, minimumXSpan());
    chartState.follow = true;
    chartState.startPinned = windowPreset === "0";
    chartState.fastDirty = true;
    state.dirty = true;
}
function updateFollowFromView(snap) {
    if (!chartState.x || !chartState.bounds) return;
    var tolerance = endTolerance();
    chartState.startPinned = chartState.x.min - chartState.bounds.min <= tolerance;
    chartState.follow = VP.isAtEnd(chartState.x, chartState.bounds, tolerance);
    if (chartState.follow && snap) {
        if (chartState.startPinned) chartState.x = { min: chartState.bounds.min, max: chartState.bounds.max };
        else chartState.x = VP.followEnd(chartState.x, chartState.bounds, chartState.bounds, minimumXSpan());
    }
}
function snapDraggedRangeEdges() {
    if (!chartState.x || !chartState.bounds) return;
    var tolerance = endTolerance(true),
        width = VP.span(chartState.x);
    if (chartState.x.min - chartState.bounds.min <= tolerance) {
        chartState.x = VP.clamp(
            { min: chartState.bounds.min, max: chartState.bounds.min + width },
            chartState.bounds,
            minimumXSpan()
        );
        chartState.startPinned = true;
        chartState.follow = VP.isAtEnd(chartState.x, chartState.bounds, tolerance);
        return;
    }
    if (chartState.bounds.max - chartState.x.max <= tolerance) {
        chartState.x = VP.followEnd(chartState.x, chartState.bounds, chartState.bounds, minimumXSpan());
        chartState.startPinned = chartState.x.min === chartState.bounds.min;
        chartState.follow = true;
        return;
    }
    chartState.startPinned = false;
    chartState.follow = false;
}
function syncTimeBounds() {
    var next = retainedTimeBounds();
    if (!next) {
        resetChartView();
        return false;
    }
    viewportController.syncBounds(next, state.frozen || state.remoteHistory.operation, smoothFollowEnabled());
    return true;
}
function formatChartTime(ms) {
    var d = new Date(ms),
        two = function (v) {
            return String(v).padStart(2, "0");
        };
    return (
        two(d.getHours()) +
        ":" +
        two(d.getMinutes()) +
        ":" +
        two(d.getSeconds()) +
        "." +
        String(d.getMilliseconds()).padStart(3, "0") +
        (Number.isInteger(ms) ? "" : (ms - Math.floor(ms)).toFixed(3).slice(2, 5).replace(/0+$/, ""))
    );
}
var timelineCache = {};
function refreshChartTimeline() {
    var overview = $("chartOverview"),
        from = $("chartFromRange"),
        to = $("chartToRange"),
        axisStart = $("chartAxisStart"),
        axisEnd = $("chartAxisEnd");
    if (!chartState.bounds || !chartState.x) {
        if (timelineCache.disabled !== true) {
            timelineCache = { disabled: true, start: "00:00", end: "00:00" };
            overview.classList.add("disabled");
            from.disabled = to.disabled = true;
            overview.removeAttribute("title");
            axisStart.textContent = axisEnd.textContent = "00:00";
        }
        return;
    }
    if (timelineCache.disabled !== false) {
        timelineCache.disabled = false;
        overview.classList.remove("disabled");
        from.disabled = to.disabled = false;
        timelineCache.min = "0";
        from.min = to.min = "0";
    }
    // While smooth following, the timeline ends at the display clock rather than the stepped data edge, so the
    // selection stays pinned to the right end instead of sawing between commits.
    var bounds =
            chartState.smoothFollowing && chartState.follow
                ? { min: chartState.bounds.min, max: Math.max(chartState.bounds.min + 1, chartState.x.max) }
                : chartState.bounds,
        total = String(Math.max(1, Math.round(VP.span(bounds)))),
        a = String(Math.max(0, Math.round(chartState.x.min - bounds.min))),
        b = String(Math.min(Number(total), Math.round(chartState.x.max - bounds.min))),
        percent = VP.toPercent(chartState.x, bounds),
        left = percent.left + "%",
        width = percent.width + "%",
        origin = Number.isFinite(samplingOrigin) ? samplingOrigin : bounds.min,
        startText = formatElapsed(bounds.min - origin),
        endText = formatElapsed(bounds.max - origin),
        title = t("lw.chartSelectedRange", {
            from: formatElapsed(chartState.x.min - origin),
            to: formatElapsed(chartState.x.max - origin)
        });
    if (timelineCache.max !== total) {
        timelineCache.max = total;
        from.max = to.max = total;
    }
    if (from.value !== a) from.value = a;
    if (to.value !== b) to.value = b;
    var fill = $("chartRangeFill");
    if (timelineCache.left !== left) {
        timelineCache.left = left;
        fill.style.left = left;
    }
    if (timelineCache.width !== width) {
        timelineCache.width = width;
        fill.style.width = width;
    }
    if (timelineCache.start !== startText) {
        timelineCache.start = startText;
        axisStart.textContent = startText;
    }
    if (timelineCache.end !== endText) {
        timelineCache.end = endText;
        axisEnd.textContent = endText;
    }
    if (timelineCache.title !== title) {
        timelineCache.title = title;
        overview.title = title;
    }
}
function draw(now) {
    var smooth = smoothFollowEnabled();
    if (!smooth) {
        if (chartState.followClock && followingChartHistory() && !state.remoteHistory.operation && chartState.bounds) {
            chartState.x = VP.followEnd(chartState.x, chartState.bounds, chartState.bounds, minimumXSpan());
            state.dirty = true;
        }
        resetFollowClock();
    } else if (advanceFollowClock(performance.now())) state.dirty = true;
    if (
        chartState.autoY &&
        (chartState.yFitMotion?.pending || (chartState.fitHold != null && now - chartState.fitHold >= VP.FIT_HOLD_MS))
    )
        state.dirty = true;
    var animating = smooth || chartState.yFitMotion?.pending;
    var interval = animating ? Math.min(80, 2 * (chartState.drawDuration || 0)) : 80;
    if (!state.dirty || ((smooth || !chartState.fastDirty) && now - lastDraw < interval)) {
        if (performance.now() >= state.remoteHistory.refreshAt)
            requestChartViewport(chartState.x, viewportController.canvasSize().w);
        else dispatchChartViewport();
        return;
    }
    var drawStarted = performance.now();
    lastDraw = now;
    state.dirty = false;
    chartState.fastDirty = false;
    var size = viewportController.canvasSize(),
        canvasWidth = size.w,
        canvasHeight = size.h;
    if (!canvasWidth || !canvasHeight) return;
    var hasBounds = syncTimeBounds(),
        config = chartHistoryConfig(),
        series = chartData(chartState.x, canvasWidth, config),
        bodyStyle = viewportController.themeStyle();
    chartState.selectedName = chartState.hoverName;
    window.EmberProbeChart.paint({
        canvas,
        ctx,
        chartState,
        norm,
        jitterBands,
        backgroundIcon: chartBackground.bitmap(bodyStyle),
        series: seriesGain.project(series),
        visibleNames: config.names,
        hasBounds,
        pixelRatio: window.devicePixelRatio * EmberProbePageZoom.scale(document),
        style: bodyStyle,
        elements: { chartEmpty: $("chartEmpty"), points: $("points"), range: $("range") },
        VP,
        padRange: VP.padRange,
        fmtNum,
        colorFor,
        styleFor,
        inspection: Inspection,
        formatChartTime,
        t,
        now,
        smoothY: smoothFollowEnabled(true),
        width: canvasWidth,
        height: canvasHeight
    });
    refreshChartTimeline();
    publishViewport();
    updateChartEmpty(series, hasBounds);
    var loadingText = t("lw.historyLoading");
    if (historyLoading.textContent !== loadingText) historyLoading.textContent = loadingText;
    historyLoading.hidden =
        !config.names.length ||
        !(
            state.remoteHistory.operation ||
            ([state.remoteHistory.pending, state.remoteHistory.inFlight].some(
                (request) => request?.configKey === config.configKey
            ) &&
                config.names.some((name) => !series.some((part) => part.item.name === name && part.arr.length)))
        );
    if (!historyLoading.hidden && !series.length) {
        $("chartEmpty").textContent = loadingText;
    }
    if (controls) controls.refresh(series);
    var duration = performance.now() - drawStarted;
    chartState.drawDuration =
        chartState.drawDuration == null
            ? duration
            : chartState.drawDuration + 0.2 * (duration - chartState.drawDuration);
}
function chartRegion(x, y) {
    var g = chartState.geometry;
    if (!g) return "none";
    if (x >= g.padL && x <= g.padL + g.pw && y >= g.padT && y <= g.padT + g.ph) return "plot";
    if (x >= g.padL && x <= g.padL + g.pw && y > g.padT + g.ph && y <= g.h) return "x";
    if (x < g.padL && y >= g.padT && y <= g.padT + g.ph) return "y";
    return "none";
}
function updateTimelineEndpoint(edge) {
    if (!chartState.bounds || !chartState.x) return;
    // Keyboard changes arrive without a pointerdown; settle the trailing display clock here instead.
    if (!chartState.endpointDrag) settleFollowView();
    if (!chartState.endpointDrag || !chartState.endpointRemembered) viewportController.remember();
    chartState.endpointRemembered = true;
    var input = edge === "min" ? $("chartFromRange") : $("chartToRange"),
        value = chartState.bounds.min + Number(input.value),
        tolerance = endTolerance(true),
        // Moving the left handle never detaches a right end that was attached when the change started.
        keepEnd = edge === "min" && (chartState.endpointDrag ? chartState.endpointFollow : chartState.follow);
    chartState.x = VP.updateEndpoint(chartState.x, edge, value, chartState.bounds, minimumXSpan());
    if (keepEnd) chartState.x.max = chartState.bounds.max;
    if (edge === "min" && chartState.x.min - chartState.bounds.min <= tolerance)
        chartState.x.min = chartState.bounds.min;
    if (edge === "max" && chartState.bounds.max - chartState.x.max <= tolerance)
        chartState.x.max = chartState.bounds.max;
    chartState.startPinned = chartState.x.min === chartState.bounds.min;
    chartState.follow = chartState.x.max === chartState.bounds.max;
    setWindowCustom();
    chartState.fastDirty = true;
    state.dirty = true;
}
function beginTimelineEndpoint(edge, event) {
    if (!chartState.bounds || !chartState.x || (event && event.button !== 0)) return;
    settleFollowView();
    chartState.endpointRemembered = false;
    chartState.endpointDrag = edge;
    chartState.endpointFollow = chartState.follow;
    if (event && Number.isFinite(event.pointerId) && event.currentTarget.setPointerCapture)
        event.currentTarget.setPointerCapture(event.pointerId);
}
function endTimelineEndpoint() {
    // Include samples delivered between the last input event and releasing the handle.
    syncTimeBounds();
    chartState.endpointDrag = null;
    chartState.endpointFollow = false;
    chartState.follow = !!(chartState.x && chartState.bounds && chartState.x.max === chartState.bounds.max);
    chartState.fastDirty = true;
    state.dirty = true;
}
$("chartFromRange").onpointerdown = function (event) {
    beginTimelineEndpoint("min", event);
};
$("chartToRange").onpointerdown = function (event) {
    beginTimelineEndpoint("max", event);
};
$("chartFromRange").oninput = function () {
    updateTimelineEndpoint("min");
};
$("chartToRange").oninput = function () {
    updateTimelineEndpoint("max");
};
$("chartFromRange").onpointerup =
    $("chartFromRange").onpointercancel =
    $("chartFromRange").onlostpointercapture =
    $("chartFromRange").onchange =
        endTimelineEndpoint;
$("chartToRange").onpointerup =
    $("chartToRange").onpointercancel =
    $("chartToRange").onlostpointercapture =
    $("chartToRange").onchange =
        endTimelineEndpoint;
$("chartRangeFill").addEventListener("pointerdown", function (e) {
    if (e.button !== 0 || !chartState.bounds || !chartState.x) return;
    e.preventDefault();
    settleFollowView();
    var fill = this,
        track = $("chartTimeline"),
        startX = EmberProbePageZoom.coordinate(e.clientX, document),
        startRange = { min: chartState.x.min, max: chartState.x.max },
        previousView = viewportController.snapshot(),
        remembered = false,
        pointerId = e.pointerId;
    chartState.follow = false;
    chartState.timelineDrag = true;
    fill.classList.add("dragging");
    fill.setPointerCapture(pointerId);
    var move = function (ev) {
        if (ev.pointerId !== pointerId) return;
        if (!remembered) viewportController.remember(previousView);
        remembered = true;
        var width = EmberProbePageZoom.rect(track).width || 1,
            delta =
                ((EmberProbePageZoom.coordinate(ev.clientX, document) - startX) / width) * VP.span(chartState.bounds);
        chartState.x = VP.panClamped(startRange, delta, chartState.bounds, minimumXSpan());
        snapDraggedRangeEdges();
        setWindowCustom();
        chartState.fastDirty = true;
        state.dirty = true;
    };
    var end = function (ev) {
        if (ev.pointerId !== pointerId) return;
        chartState.timelineDrag = false;
        fill.classList.remove("dragging");
        if (fill.hasPointerCapture(pointerId)) fill.releasePointerCapture(pointerId);
        fill.removeEventListener("pointermove", move);
        fill.removeEventListener("pointerup", end);
        fill.removeEventListener("pointercancel", end);
    };
    fill.addEventListener("pointermove", move);
    fill.addEventListener("pointerup", end);
    fill.addEventListener("pointercancel", end);
});
function loop(now) {
    draw(now);
    drawFrequencyMotion(now);
    requestAnimationFrame(loop);
}
function renderElfDiagnostics() {
    EmberProbeRuntime.renderElfDiagnostics($("importDiagnostics"), impWarnings, impError, t("common.diagnostics"), t);
}
window.EmberProbeMessages.connect(window, {
    importChartBackgroundIcon: function (m) {
        chartBackground.importPng(m);
    },
    chartBackgroundIcon: function (m) {
        chartBackground.receive(m);
    },
    sidebarImportResult: function (m) {
        setStatusKey(
            !m.sourceCount ? "lw.sidebarEmpty" : m.added ? "lw.sidebarImported" : "lw.sidebarAlreadyImported",
            { n: m.added || 0 }
        );
    },
    seriesStyles: function (m) {
        state.seriesStyles = Styles.clean(m.styles);
        renderVars();
        notifyAnalysis("style");
        state.dirty = true;
    },
    watchList: function (m) {
        var incoming = (m.items || []).slice();
        var removed = state.watch
            .filter(function (w) {
                return !incoming.some(function (next) {
                    return next.name === w.name;
                });
            })
            .map(function (w) {
                return w.name;
            });
        if (removed.includes(analysis.focused))
            state.hidden = Analysis.restore(
                analysis,
                incoming.map(function (w) {
                    return w.name;
                })
            );
        // Curve visibility is kept for watches missing from this list: a list sent while layouts are
        // still resolving can omit them briefly, and they must come back as the user left them.
        // Removing a watch here (removeVar) is what forgets its curve.
        removed.forEach(function (name) {
            delete state.latest[name];
            delete state.latestText[name];
            delete state.latestEnum[name];
            delete state.latestPointer[name];
            valueTree.pointers.forget(name);
            seriesGain.forget(name);
        });
        // A view saved before pointer curves started hidden keeps the pointer curves it showed.
        if (legacyPointerCurves) {
            incoming.forEach(function (item) {
                if (item.isPointer && state.hidden[item.name] === undefined) state.hidden[item.name] = false;
            });
            legacyPointerCurves = false;
            saveUi();
        }
        state.watch = incoming;
        state.watch.forEach(hidePointerCurve);
        if (m.resetValues) {
            valueTree.pointers.clear();
            state.watch.forEach(function (item) {
                delete state.latest[item.name];
                delete state.latestText[item.name];
                delete state.latestEnum[item.name];
                delete state.latestPointer[item.name];
            });
        }
        valueTree.runtimeExpansionsReady();
        renderVars();
        notifyAnalysis("config");
        importDialog.updateSelections();
        state.dirty = true;
    },
    variablesList: function (m) {
        impWarnings = m.warnings || [];
        impError = m.error || "";
        renderElfDiagnostics();
        importPicker.reset();
        state.allSymbols = m.symbols || [];
        impTypesReady = true;
        state.symbols = new Map(state.allSymbols.map((symbol) => [symbol.name, symbol]));
        renderVars();
        if (!importDialog.openIfRequested()) {
            if (importDialog.isOpen()) renderImport();
            variableEntry.render();
        }
    },
    curveVisibility: function (m) {
        // A panel VS Code restored keeps its own state; a newly opened one adopts the host's copy.
        if (!(saved && saved.hidden) && m.hidden && typeof m.hidden === "object") {
            state.hidden = Object.create(null);
            Object.keys(m.hidden).forEach(function (name) {
                state.hidden[name] = !!m.hidden[name];
            });
            renderVars();
            notifyAnalysis("visibility");
            state.dirty = true;
        }
        curveVisibilityLoaded = true;
        saveUi();
    },
    variablesListReset: function (m) {
        impWarnings = m.warnings || [];
        impError = "";
        renderElfDiagnostics();
        importPicker.reset();
        if ((m.version || "") !== state.version || (m.generation ?? null) !== state.generation)
            state.importPicks.clear();
        state.version = m.version || "";
        state.generation = m.generation ?? null;
        if (valueTree.pointers.expire()) saveUi();
        layoutExpansionUi.reset();
        for (const item of state.watch) {
            delete item.layoutExpansions;
            item.layoutExpansionGeneration = -1;
        }
        impTypesReady = false;
        state.allSymbols = [];
        variableEntry.hide();
        state.symbols.clear();
        renderVars();
        impTypeChunks = 0;
        impLayoutPending.clear();
        if (importDialog.isOpen()) renderImport();
    },
    variablesListChunk: function (m) {
        if (m.version !== state.version) return;
        const symbols = m.symbols || [];
        for (const symbol of symbols) {
            state.allSymbols.push(symbol);
            state.symbols.set(symbol.name, symbol);
        }
        if (
            importDialog.isOpen() &&
            (state.allSymbols.length <= 1000 || state.allSymbols.length % 10000 < symbols.length)
        )
            renderImport();
    },
    variablesListDone: function (m) {
        if (m.version && m.version !== state.version) return;
        if (Array.isArray(m.warnings)) impWarnings = m.warnings;
        impError = m.error || "";
        renderElfDiagnostics();
        if (!importDialog.openIfRequested() && importDialog.isOpen()) renderImport();
    },
    variableTypes: function (m) {
        if (m.version !== state.version) return;
        for (const update of m.symbols || []) {
            const symbol = state.symbols.get(update.name);
            if (symbol) Object.assign(symbol, update);
        }
        if (++impTypeChunks % 10 === 0 && importDialog.isOpen()) renderImport();
    },
    variableTypesDone: function (m) {
        if (m.version !== state.version) return;
        if (Array.isArray(m.warnings)) impWarnings = m.warnings;
        renderElfDiagnostics();
        impTypesReady = true;
        renderVars();
        if (importDialog.isOpen()) renderImport();
        variableEntry.refresh();
    },
    layoutExpansionResult: function (m) {
        layoutExpansionUi.receive(m);
    },
    compositeLayoutResult: function (m) {
        if (m.version !== state.version || (m.generation != null && m.generation !== state.generation)) return;
        impLayoutPending.delete(m.name);
        const symbol = state.symbols.get(m.name);
        if (!symbol) return;
        const pointerWaiter = pointerLayoutWaiters.delete(m.name);
        if (pointerWaiter && !symbol.isComposite) {
            // Scalars keep their identity; only the type graph is needed to expand them.
            symbol.runtimeLayout = m.layout?.runtimeLayout || null;
            if (symbol.runtimeLayout) renderVars();
            else symbol.layoutError = m.error || t("lw.compositeNoLayout");
        } else {
            symbol.layoutError = m.layout ? "" : m.error || t("lw.compositeNoLayout");
            if (m.layout) {
                symbol.compositeLayout = m.layout;
                symbol.layoutExpansions = m.layoutExpansions;
                symbol.layoutExpansionGeneration = m.layoutExpansionGeneration;
                symbol.runtimeLayout = m.layout.runtimeLayout || null;
                if (valueTree.hasWatchedBase(m.name)) renderVars();
            }
        }
        if (importPicker.resolved(symbol)) renderImport();
    },
    addResolved: function (m) {
        if (m.version && m.version !== state.version) return;
        if (variableEntry.onResolved(m)) addSymbol(m.symbol, true);
    },
    variableChoices: function (m) {
        variableEntry.onChoices(m);
    },
    liveCompositeSample: function (m) {
        if (running && Number.isFinite(m.actualHz)) $("rate").textContent = rateText(m.actualHz, m.bytesPerSecond);
        onCompositeSamples(m.samples || []);
    },
    debugSessionChanged: syncHistoryRevision,
    liveStatus: function (m) {
        var fresh = window.EmberProbeRuntime.liveState({ running: running }, m).fresh;
        document.body.classList.toggle("debug-stale", !fresh);
        if (viewportController.acquisitionStatus(running, m, state.frozen || state.remoteHistory.operation))
            state.dirty = true;
        if (typeof m.running === "boolean") {
            const changed = running !== m.running;
            running = m.running;
            if (changed) notifyAnalysis("run");
            if (!running) {
                $("rate").textContent = rateText(0, 0);
                $("rate").title = "";
            }
        }
        samplingSpeedControl.receiveStatus(m, { running: running, starting: false });
        applyUnlimitedStatus(m);
        if (typeof m.actualHz === "number" && running) {
            $("rate").textContent = rateText(m.actualHz, m.bytesPerSecond);
        }
        $("rate").title = samplingSpeedControl.rateTitleFor(m, frequencyControl.requestedHz, running);
        starting = false;
        updateRun();
        if (m.error && (m.key || m.message != null)) setStatusMsg(m, "error", "live");
        else if (m.severity === "warning" && (m.key || m.message != null)) setStatusMsg(m, "warning", "live");
        else if (running) panelNotice("live", null);
        !m.error && m.severity !== "warning" && (m.key || m.message != null)
            ? setStatusMsg({ key: m.key, params: m.params, message: m.message })
            : setStatusKey(running ? "sb.sampling" : "sb.stopped");
    },
    liveError: function (m) {
        if (!variableEntry.onError(m)) return;
        liveErrorCode = (m.diagnostic && m.diagnostic.code) || null;
        if (!m.key && !m.message) return setStatusMsg({ key: "lw.error" }, "error", "live");
        // A raw OpenOCD line cannot be translated, so a localized title says what it is.
        var raw = !m.key && !(m.diagnostic && m.diagnostic.code);
        panelNotice("live", window.EmberProbeNotice.hostNotice({ error: m, titleKey: raw ? "lw.samplingError" : "" }));
    },
    archiveBudget: function (m) {
        if (m.limitCleared && liveErrorCode === "SAMPLING_ARCHIVE_FULL") panelNotice("live", null);
        samplingSpeedControl.applyArchiveBudget(m.archive, running, true);
        if (running) $("rate").title = samplingSpeedControl.rateTitleFor({}, frequencyControl.requestedHz, running);
    },
    chartHistoryLimited: function () {
        setStatusKey("lw.memoryHistoryLimited", null, "warning", "history-limited");
    },
    setLang: function (m) {
        setLang(m.lang);
    }
});
$("run").onclick = function () {
    running || starting ? stop() : start();
};

$("clear").onclick = function () {
    clearHistory();
};
$("freeze").onclick = function () {
    if (state.frozen) resumeChart();
    else freezeChart();
};
$("timeWindow").onchange = function () {
    if (this.value !== "custom") {
        var selected = this.value;
        viewportController.remember();
        applyWindowPreset(selected);
        saveUi();
    }
};

$("norm").onclick = function () {
    axisModes[norm ? "norm" : "raw"] = {
        y: chartState.y,
        autoY: chartState.autoY,
        origin: chartState.axisOrigin,
        fitMode: chartState.fitMode
    };
    viewportController.reset();
    norm = !norm;
    var mode = axisModes[norm ? "norm" : "raw"] || { y: null, autoY: true };
    chartState.y = mode.y;
    chartState.axisOrigin = mode.origin;
    chartState.autoY = mode.autoY;
    chartState.fitMode = mode.fitMode || "fill";
    chartState.fitRequested = mode.autoY;
    $("norm").classList.toggle("ghost", !norm);
    saveUi();
    chartState.fastDirty = true;
    state.dirty = true;
};
function setChartSettings(open) {
    $("chartSettingsPopup").hidden = !open;
    $("chartSettingsToggle").setAttribute("aria-expanded", String(open));
}
var chartBackground = window.EmberProbeBackgroundIconController.create({
    document,
    post,
    changed: function () {
        chartState.fastDirty = true;
        state.dirty = true;
    }
});
var samplingSpeedControl = EmberProbeSamplingSpeedControl.create({ document, post, t, noticeArea, formatElapsed });
const frequencyControl = EmberProbeFrequencyControl.create({
    $,
    t,
    post,
    samplingSpeedControl,
    initialHz: CFG.frequencyHz
});
const { renderUnlimited, drawFrequencyMotion, applyUnlimitedStatus } = frequencyControl;
$("chartSettingsToggle").onclick = function () {
    setChartSettings($("chartSettingsPopup").hidden);
};
$("chartSettings").addEventListener("keydown", function (e) {
    if (e.key !== "Escape" || $("chartSettingsPopup").hidden) return;
    e.preventDefault();
    e.stopPropagation();
    setChartSettings(false);
    $("chartSettingsToggle").focus();
});
$("chartSettings").addEventListener("focusout", function (e) {
    if (!$("chartSettings").contains(e.relatedTarget)) setChartSettings(false);
});
document.addEventListener("pointerdown", function (e) {
    if (!$("chartSettings").contains(e.target)) setChartSettings(false);
});
$("jitterBands").checked = jitterBands;
$("jitterBands").onchange = function () {
    jitterBands = this.checked;
    saveUi();
    chartState.fastDirty = true;
    state.dirty = true;
};
// Workspace setting kept by the host; the switch follows the host's reply.
$("pointerExpandedOnly").onchange = function () {
    post({ type: "setPointerExpandedOnly", enabled: this.checked });
};
$("timeWindow").value = windowPreset;
window.EmberProbeMessages.connect(window, {
    chartHistoryReady: syncHistoryRevision,
    samplingArchiveInfo: function (m) {
        if ((m.historyRevision ?? 0) !== historyRevision) return;
        if (historyClearPending) return;
        var first = Number(m.firstTimestampMs);
        if (Number(m.rows) > 0 && Number.isFinite(first)) samplingOrigin = first;
        if (m.openExport) exportDialog.show(m);
    },
    chartValues: function (m) {
        if (historyClearPending) return;
        (m.samples || []).forEach(function (sample) {
            state.latest[sample.name] = sample.value;
            state.latestText[sample.name] =
                sample.diagnostic?.code === "LIVE_NULL_POINTER" ? t("lw.pointeeNull") : (sample.valueText ?? null);
            state.latestEnum[sample.name] = sample.enumText ?? null;
            state.latestPointer[sample.name] = EmberProbeValueTree.pointerReading(sample);
            valueTree.pointers.rememberSample(sample);
        });
        valueRefresh.schedule();
        applyUnlimitedStatus(m);
        samplingSpeedControl.receiveStatus(m);
        samplingSpeedControl.applyArchiveBudget(m.archive, running);
        if (running && Number.isFinite(m.actualHz)) {
            $("rate").textContent = rateText(m.actualHz, m.bytesPerSecond);
            $("rate").title = samplingSpeedControl.formatRateTitle(
                m,
                frequencyControl.requestedHz,
                samplingSpeedControl.archiveRemainingSeconds(running)
            );
        }
    },
    chartHistoryStatus: function (m) {
        if (historyClearPending || (m.historyRevision ?? 0) !== historyRevision) return;
        var previousStatus = state.remoteHistory.liveStatus;
        if (m.limited && !previousStatus?.limited)
            setStatusKey("lw.memoryHistoryLimited", null, "warning", "history-limited");
        state.remoteHistory.liveStatus = m;
        if (!m.bounds && m.limited && !state.frozen) {
            resetChartHistoryViews();
        }
        if (!state.frozen) {
            var config = chartHistoryConfig(),
                view = state.remoteHistory.view;
            if (
                !followingChartHistory() ||
                !config.names.length ||
                !view ||
                view.configKey !== config.configKey ||
                performance.now() - view.receivedAt > 1000
            )
                state.remoteHistory.status = m;
            state.dirty ||=
                previousStatus?.revision !== m.revision ||
                previousStatus?.bounds?.min !== m.bounds?.min ||
                previousStatus?.bounds?.max !== m.bounds?.max ||
                previousStatus?.limited !== m.limited;
        }
        if (samplingOrigin === null && m.bounds) samplingOrigin = m.bounds.min;
        notifyAnalysis("historyStatus");
    },
    chartFftResult: (m) => fftController.onResult(m),
    chartViewportResult: function (m) {
        var request = state.remoteHistory.inFlight;
        if (!request || request.requestId !== m.requestId) return;
        state.remoteHistory.inFlight = null;
        if (
            m.historyRevision === historyRevision &&
            !historyClearPending &&
            request.configKey === chartHistoryConfig().configKey &&
            (m.snapshotId || null) === state.remoteHistory.snapshotId
        ) {
            if (m.error) {
                setStatusMsg({ message: m.error }, "error", "history");
                state.remoteHistory.failed = {
                    key: request.key,
                    configKey: request.configKey,
                    purpose: request.purpose,
                    at: performance.now()
                };
                state.dirty = true;
            } else {
                state.remoteHistory[request.purpose === "overview" ? "overview" : "view"] = {
                    series: window.EmberProbeChartTransport.decodeViewport(m.series || []),
                    range: request.range,
                    width: request.width,
                    configKey: request.configKey,
                    revision: m.revision,
                    receivedAt: performance.now()
                };
                if (
                    request.purpose === "detail" &&
                    !state.frozen &&
                    (followingChartHistory() || m.revision >= (state.remoteHistory.status?.revision ?? -Infinity))
                ) {
                    state.remoteHistory.status = {
                        revision: m.revision,
                        bounds: m.bounds,
                        variables: m.variables,
                        limited: m.limited,
                        bytes: m.bytes,
                        maxBytes: m.maxBytes
                    };
                    commitFollowClock(m.bounds);
                    syncTimeBounds();
                    notifyAnalysis("historyStatus");
                }
                if (request.purpose !== "overview" || !historyViewport.covers(chartState.x, request.configKey)) {
                    state.dirty = true;
                    if (request.purpose === "detail") chartState.fastDirty = true;
                }
            }
        }
        requestChartViewport(chartState.x, viewportController.canvasSize().w);
    },
    chartFreezeResult: function (m) {
        if (m.historyRevision !== historyRevision || m.requestId !== state.remoteHistory.operation) return;
        state.remoteHistory.operation = null;
        if (m.error) {
            if (!chartState.acquisitionStopped) chartState.heldFitX = null;
            setStatusMsg({ message: m.error }, "error", "history");
            return;
        }
        state.remoteHistory.snapshotId = m.snapshotId;
        state.remoteHistory.status = m;
        cancelChartHistoryRequests();
        state.frozen = true;
        $("freeze").textContent = t("lw.resume");
        chartState.follow = false;
        notifyAnalysis("freeze");
        state.dirty = true;
        chartState.fastDirty = true;
        renderVars();
    },
    samplingHistoryCleared: syncHistoryRevision,
    exportCsvProgress: function (m) {
        $("export").disabled = true;
        setStatusKey("lw.exportProgress", { percent: Math.max(0, Math.min(100, Math.round(Number(m.percent) || 0))) });
    },
    exportCsvResult: function (m) {
        $("export").disabled = false;
        setStatusKey(running ? "sb.sampling" : "sb.stopped");
        if (m.ok)
            panelNotice("export", {
                level: "success",
                title: { key: "lw.exportSuccess", params: { series: m.seriesCount, rows: m.rowCount } },
                text: m.file || "",
                timeoutMs: 8000,
                actions: [{ label: { key: "msg.revealInFolder" }, message: { type: "revealCsvExport" } }]
            });
        else if (m.aborted)
            panelNotice("export", { level: "info", text: { key: "lw.exportCancelled" }, timeoutMs: 4000 });
        else if (!m.cancelled && m.message)
            panelNotice("export", {
                level: "error",
                text: { key: "lw.exportFailed", params: { msg: m.message } }
            });
    },
    pointerSampling: function (m) {
        $("pointerExpandedOnly").checked = m.expandedOnly === true;
    },
    liveUnlimited: frequencyControl.liveUnlimited,
    liveFrequency: frequencyControl.liveFrequency,
    samplingSpeedConfig: function (m) {
        samplingSpeedControl.receiveConfig(m);
        renderUnlimited();
    }
});
EmberProbePageZoom.create({
    target: window,
    api,
    state,
    saved: saved?.pageZoom,
    save: saveUi,
    changed: function () {
        viewportController.invalidateCanvas();
        panelLayout.apply();
    }
});
panelLayout.apply();
window.addEventListener("resize", function () {
    viewportController.invalidateCanvas();
});
renderUnlimited(true);
samplingSpeedControl.render();
updateRun();
if (norm) $("norm").classList.remove("ghost");
// Persist identity before the ready handshake, including for a chart closed during initialization.
saveUi();
post({ type: "samplingArchiveInfo", historyRevision: historyRevision });
post({ type: "ready" });
requestAnimationFrame(loop);
