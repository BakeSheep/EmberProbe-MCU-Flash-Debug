"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports)
        module.exports = factory(
            require("./fftChart"),
            require("./fftEngine"),
            require("./fftAnalysis"),
            require("./fftHud"),
            require("./fftCsv"),
            require("./chartTransport"),
            require("../pageZoom")
        );
    else
        root.EmberProbeFftController = factory(
            root.EmberProbeFftChart,
            root.EmberProbeFftEngine,
            root.EmberProbeFftAnalysis,
            root.EmberProbeFftHud,
            root.EmberProbeFftCsv,
            root.EmberProbeChartTransport,
            root.EmberProbePageZoom
        );
})(globalThis, function (chart, engine, fftAnalysis, fftHud, fftCsv, transport, zoom) {
    const LIVE_INTERVAL_MS = 33;
    const DECAY_TICK_MS = 50;
    const MAX_LIVE_BYTES_PER_MS = 8192;
    const selectChoices = {
        sourceMode: engine.SOURCE_MODES,
        fftSize: engine.FFT_SIZES,
        window: engine.WINDOWS,
        peakHoldMode: fftAnalysis.PEAK_HOLD_MODES,
        averageCount: fftAnalysis.AVERAGE_COUNTS
    };
    const segChoices = {
        yMode: ["db", "dbc", "psd", "linear", "rms"],
        xScale: ["linear", "log"]
    };
    const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

    function create(analysis, initial, t, save, view = globalThis, clock = view.performance) {
        const doc = view.document;
        const $ = (id) => doc.getElementById(id);
        const canvas = $("fftCanvas");
        const wrap = $("chartWrap");
        const pane = $("fftPane");
        const split = $("fftSplitter");
        const tooltip = $("fftTooltip");
        const focusBtn = $("fftFocusBtn");
        const focusPopup = $("fftFocusPopup");
        const markerHud = $("fftMarkerHud");
        const activeChips = $("fftActiveChips");
        const settingsToggle = $("fftSettingsToggle");
        const settingsPopup = $("fftSettingsPopup");
        const clearHoldBtn = $("fftClearHold");
        const accumulator = fftAnalysis.createTraceAccumulator(clock);
        const viewHistory = fftAnalysis.createViewHistory(20);
        const cachedCanvas = { w: 0, h: 0 };

        function invalidateCanvas() {
            cachedCanvas.w = cachedCanvas.h = 0;
        }

        function canvasSize() {
            if (!cachedCanvas.w || !cachedCanvas.h) {
                cachedCanvas.w = canvas.clientWidth;
                cachedCanvas.h = canvas.clientHeight;
            }
            return cachedCanvas;
        }

        const state = {
            open: initial?.open === true,
            maximized: initial?.maximized === true,
            heightRatio: Number.isFinite(initial?.heightRatio) ? clamp(initial.heightRatio, 0.15, 0.85) : 0.46,
            removeDc: initial?.removeDc !== false,
            staticWelch: initial?.staticWelch === true,
            showPeaks: initial?.showPeaks !== false,
            snapPeak: initial?.snapPeak !== false,
            showHarmonics: initial?.showHarmonics === true,
            showTimeGate: initial?.showTimeGate !== false,
            autoY: true,
            viewX: null,
            viewY: null,
            pointer: null,
            hoverAxis: null,
            hoverName: null,
            geometry: null,
            rawSeries: [],
            series: [],
            focusedName: null,
            markers: [],
            error: false,
            limited: false,
            inFlight: null,
            pending: false,
            timer: null,
            decayTimer: null,
            last: -Infinity,
            interval: LIVE_INTERVAL_MS,
            lastInput: null,
            resultEnd: null,
            autoSizes: new Map(),
            rateBoundary: null,
            restartPending: false,
            frame: null,
            seq: 0,
            drag: null,
            markerDrag: null,
            boxZoom: null,
            resize: null,
            preClickMarkers: null,
            lastHoldMode: initial?.peakHoldMode === "decay" ? "decay" : "hold",
            settingsOpen: false,
            focusOpen: false,
            urgentPending: false,
            focusOrderKey: "",
            focusOptionButtons: new Map(),
            lastWarningsKey: "",
            lastSummaryKey: "",
            summaryNodes: null,
            lastMarkerHudKey: "",
            markerHudParts: null,
            lastChipsKey: "",
            lastTooltipKey: "",
            tooltipPool: null,
            tooltipWidth: 0,
            tooltipHeight: 0,
            renderCache: null,
            timerDue: Infinity
        };

        const selectControls = {
            sourceMode: $("fftSource"),
            fftSize: $("fftSize"),
            window: $("fftWindow"),
            peakHoldMode: $("fftPeakHold"),
            averageCount: $("fftAverage")
        };
        const segControls = {
            yMode: $("fftYMode"),
            xScale: $("fftXScale")
        };

        function okSeries() {
            return state.series.filter((s) => s.status === "ok");
        }

        function focusedSeries(list = okSeries()) {
            if (!list.length) return null;
            return list.find((s) => s.name === state.focusedName) || list[0];
        }

        function activeSeries(list = okSeries()) {
            if (!list.length) return null;
            return (state.hoverName && list.find((s) => s.name === state.hoverName)) || focusedSeries(list);
        }

        function evaluateMarker(marker, focused) {
            if (!focused) return null;
            const power = focused.displayPower;
            const mags = power || focused.displayMagnitudes || focused.magnitudes;
            const last = mags.length - 1;
            const bin = fftAnalysis.markerBin(focused, marker.freqHz, state.xScale === "log");
            if (bin === null) return { freqHz: marker.freqHz, amplitude: null, db: null, bin };
            const gain = analysis.getGain(focused.name);
            const { effGain, rms, isLogY } = fftAnalysis.yModeTransform(focused, gain, state.yMode);
            let floorDb = engine.DB_FLOOR;
            if (isLogY) {
                const ref = fftAnalysis.carrierReference(focused);
                const scaledRef = engine.scaleAmplitude(ref, effGain, rms, false);
                floorDb = scaledRef > 0 ? engine.dynamicDbFloor(20 * Math.log10(scaledRef)) : engine.DB_FLOOR;
                if (state.renderCache?.focusedSeries === focused && Number.isFinite(state.renderCache.floorDb)) {
                    floorDb = Math.min(floorDb, state.renderCache.floorDb);
                }
            }
            const rawAmp = power ? Math.sqrt(power[bin]) : mags[bin];
            const amp = engine.scaleAmplitude(rawAmp, effGain, rms, bin === 0 || bin === last);
            const dbVal = engine.toDb(amp, floorDb);
            return { freqHz: marker.freqHz, amplitude: amp, db: dbVal, bin };
        }

        function copyReport() {
            const focused = activeSeries();
            if (!focused) return false;
            const evaluated = state.markers.map((m) => evaluateMarker(m, focused)).filter(Boolean);
            const text = fftAnalysis.formatMarkerReport(
                focused,
                analysis.displayName(focused.name),
                evaluated,
                state.yMode
            );
            if (!text) return false;
            const write = view.navigator?.clipboard?.writeText;
            if (typeof write === "function") {
                try {
                    Promise.resolve(write.call(view.navigator.clipboard, text)).catch(() => {});
                } catch {}
            }
            hud.flashCopied();
            return true;
        }

        function syncHoldControls() {
            const active = state.peakHoldMode !== "off";
            if (selectControls.peakHoldMode) selectControls.peakHoldMode.value = state.peakHoldMode;
            if (clearHoldBtn) clearHoldBtn.disabled = !active;
        }

        function syncWelchControl() {
            const control = $("fftWelch");
            control.disabled = state.averageCount === 1;
            if (control.disabled) state.staticWelch = false;
            control.checked = state.staticWelch;
        }

        function updateAveraging() {
            const refreshStatic = state.staticWelch && !liveRequest();
            syncWelchControl();
            accumulator.reset();
            recomputeLocal();
            if (refreshStatic && state.open) softRefresh();
            save();
        }

        const hud = fftHud.create({
            doc,
            view,
            analysis,
            state,
            t,
            elements: {
                tooltip,
                markerHud,
                focusBtn,
                focusPopup,
                summary: $("fftSummary"),
                warnings: $("fftWarnings"),
                empty: $("fftEmpty"),
                activeChips
            },
            evaluateMarker,
            focusedSeries,
            activeSeries,
            setFocusOpen,
            onSelectFocus: (name) => {
                if (state.focusedName === name) return;
                state.focusedName = name;
                if (state.peakHoldMode === "decay") accumulator.decay("decay", undefined, name);
                describe();
            },
            onClearMarkers: () => {
                state.markers = [];
                hud.renderMarkerHud();
                repaint();
            },
            onCopyReport: copyReport,
            onDisableHold: () => {
                state.peakHoldMode = "off";
                accumulator.clearHold();
                recomputeLocal();
                syncHoldControls();
                save();
            },
            onClearHoldEnvelope: () => {
                accumulator.clearHold();
                recomputeLocal();
            },
            onDisableAverage: () => {
                state.averageCount = 1;
                if (selectControls.averageCount) selectControls.averageCount.value = "1";
                updateAveraging();
            },
            onResetSource: () => {
                state.sourceMode = "viewport";
                if (selectControls.sourceMode) selectControls.sourceMode.value = "viewport";
                accumulator.reset();
                viewHistory.clear();
                resetView();
                softRefresh();
                save();
            }
        });

        for (const [key, list] of Object.entries(selectChoices)) {
            state[key] = list.includes(initial?.[key]) ? initial[key] : list[0];
            const control = selectControls[key];
            if (!control) continue;
            control.value = String(state[key]);
            control.addEventListener("change", () => {
                const next = list.find((v) => String(v) === control.value) ?? list[0];
                state[key] = next;
                if (key === "peakHoldMode") {
                    if (next !== "off") state.lastHoldMode = next;
                    if (next === "off") accumulator.clearHold();
                    recomputeLocal();
                    syncHoldControls();
                    save();
                    return;
                }
                if (key === "averageCount") {
                    updateAveraging();
                    return;
                }
                accumulator.reset();
                if (key === "sourceMode") {
                    viewHistory.clear();
                    resetView();
                } else {
                    state.autoY = true;
                    state.viewY = null;
                }
                hud.renderActiveChips();
                softRefresh();
                save();
            });
        }

        function syncSegmented(key) {
            const group = segControls[key];
            if (!group) return;
            for (const btn of group.querySelectorAll("button[data-value]")) {
                btn.setAttribute("aria-pressed", String(btn.dataset.value === String(state[key])));
            }
        }

        for (const [key, list] of Object.entries(segChoices)) {
            state[key] = list.includes(initial?.[key]) ? initial[key] : list[0];
            syncSegmented(key);
            const group = segControls[key];
            if (!group) continue;
            group.addEventListener("click", (e) => {
                const btn = e.target.closest?.("button[data-value]");
                if (!btn || !group.contains(btn)) return;
                const next = list.find((v) => String(v) === btn.dataset.value);
                if (!next || next === state[key]) return;
                state[key] = next;
                syncSegmented(key);
                viewHistory.clear();
                if (key === "yMode") {
                    state.autoY = true;
                    state.viewY = null;
                    repaint();
                } else {
                    resetView();
                }
                hud.renderMarkerHud();
                save();
            });
        }

        function bindSwitch(id, prop, onChange) {
            const el = $(id);
            if (!el) return;
            el.checked = !!state[prop];
            el.addEventListener("change", () => {
                state[prop] = el.checked;
                onChange();
                save();
            });
        }

        bindSwitch("fftRemoveDc", "removeDc", () => {
            accumulator.reset();
            state.autoY = true;
            state.viewY = null;
            softRefresh();
        });
        bindSwitch("fftWelch", "staticWelch", () => {
            if (!liveRequest() && state.open) {
                accumulator.reset();
                softRefresh();
            }
        });
        syncWelchControl();
        bindSwitch("fftShowPeaks", "showPeaks", () => repaint());
        bindSwitch("fftSnapPeak", "snapPeak", () => repaint());
        bindSwitch("fftHarmonics", "showHarmonics", () => repaint());
        bindSwitch("fftShowGate", "showTimeGate", () => syncTimeGate());
        syncHoldControls();

        if (clearHoldBtn) {
            clearHoldBtn.addEventListener("click", () => {
                accumulator.clearHold();
                recomputeLocal();
            });
        }

        function positionPopup(popup, anchor, fallbackW, fallbackH, alignLeft = false) {
            if (!popup || !anchor) return;
            const rect = zoom.rect(anchor);
            const vp = zoom.viewport(view);
            const popW = popup.offsetWidth || fallbackW;
            const popH = popup.offsetHeight || fallbackH;
            const rawLeft = alignLeft ? rect.left : rect.right - popW;
            const left = clamp(rawLeft, 6, Math.max(6, vp.width - popW - 6));
            const below = rect.bottom + 6;
            const top = below + popH <= vp.height - 6 ? below : Math.max(6, rect.top - popH - 6);
            popup.style.left = left + "px";
            popup.style.top = top + "px";
        }

        function positionSettingsPopup() {
            positionPopup(settingsPopup, settingsToggle, 296, 320);
        }

        function positionFocusPopup() {
            positionPopup(focusPopup, focusBtn, 220, 160, true);
        }

        function setFocusOpen(open, restoreFocus = false) {
            if (!focusPopup || !focusBtn) return;
            const next = !!open && !focusBtn.disabled && !focusBtn.hidden;
            state.focusOpen = next;
            focusPopup.hidden = !next;
            focusBtn.setAttribute("aria-expanded", String(next));
            if (next) {
                setSettingsOpen(false);
                positionFocusPopup();
            } else if (restoreFocus) focusBtn.focus();
        }

        function setSettingsOpen(open, restoreFocus = false) {
            if (!settingsPopup || !settingsToggle) return;
            state.settingsOpen = !!open;
            settingsPopup.hidden = !open;
            settingsToggle.setAttribute("aria-expanded", String(!!open));
            if (open) {
                setFocusOpen(false);
                positionSettingsPopup();
            } else if (restoreFocus) settingsToggle.focus();
        }

        if (focusBtn && focusPopup) {
            focusBtn.addEventListener("click", () => setFocusOpen(!state.focusOpen));
        }

        if (settingsToggle && settingsPopup) {
            settingsToggle.addEventListener("click", () => setSettingsOpen(!state.settingsOpen));
        }
        doc.addEventListener("pointerdown", (e) => {
            if (
                state.settingsOpen &&
                settingsPopup &&
                settingsToggle &&
                !settingsPopup.contains(e.target) &&
                !settingsToggle.contains(e.target)
            ) {
                setSettingsOpen(false);
            }
            if (
                state.focusOpen &&
                focusPopup &&
                focusBtn &&
                !focusPopup.contains(e.target) &&
                !focusBtn.contains(e.target)
            ) {
                setFocusOpen(false);
            }
            const warningsEl = $("fftWarnings");
            const warnPop = warningsEl?.querySelector(".fft-warning-popover");
            const warnBadge = warningsEl?.querySelector(".fft-warning-badge");
            if (warnPop && !warnPop.hidden && !warningsEl.contains(e.target)) {
                warnPop.hidden = true;
                if (warnBadge) {
                    warnBadge.dataset.pinned = "false";
                    warnBadge.setAttribute("aria-expanded", "false");
                }
            }
        });
        doc.addEventListener("keydown", (e) => {
            if (e.key === "Shift") {
                if (state.open && state.pointer && !state.drag && !state.boxZoom && !state.markerDrag) {
                    updateCursor(state.pointer, state.geometry, true);
                }
                return;
            }
            if (e.key !== "Escape") return;
            if (state.focusOpen) {
                e.preventDefault();
                e.stopPropagation();
                setFocusOpen(false, true);
            } else if (state.settingsOpen) {
                e.preventDefault();
                e.stopPropagation();
                setSettingsOpen(false, true);
            }
        });
        doc.addEventListener("keyup", (e) => {
            if (
                e.key === "Shift" &&
                state.open &&
                state.pointer &&
                !state.drag &&
                !state.boxZoom &&
                !state.markerDrag
            ) {
                updateCursor(state.pointer, state.geometry, false);
            }
        });

        function options() {
            const { sourceMode, fftSize, window, removeDc } = state;
            return { sourceMode, fftSize, window, removeDc };
        }

        function saved() {
            const {
                open,
                maximized,
                heightRatio,
                yMode,
                xScale,
                peakHoldMode,
                averageCount,
                staticWelch,
                showPeaks,
                snapPeak,
                showHarmonics,
                showTimeGate
            } = state;
            return {
                open,
                maximized,
                heightRatio,
                yMode,
                xScale,
                peakHoldMode,
                averageCount,
                staticWelch,
                showPeaks,
                snapPeak,
                showHarmonics,
                showTimeGate,
                ...options()
            };
        }

        function syncTimeGate() {
            if (!analysis.setHighlightRange) return;
            const focused = state.open && state.showTimeGate ? focusedSeries() : null;
            if (!focused?.analysisRange) {
                analysis.setHighlightRange(null);
                return;
            }
            const liveAnchored =
                liveRequest() &&
                focused.atTail &&
                Number.isFinite(state.resultEnd) &&
                focused.analysisRange.max >= state.resultEnd;
            analysis.setHighlightRange({
                name: focused.name,
                fftSize: focused.fftSize,
                sampleCount: focused.sampleCount,
                min: focused.analysisRange.min,
                max: focused.analysisRange.max,
                sourceMode: state.sourceMode,
                truncated: !!focused.truncated,
                gapCount: focused.gapCount || 0,
                liveAnchored,
                anchorUntil: focused.analysisRange.max + engine.LIVE_HOLD_MS
            });
        }

        function schedulePaint() {
            if (state.frame !== null || !state.open) return;
            state.frame = view.requestAnimationFrame(() => {
                state.frame = null;
                repaint();
            });
        }

        function repaint() {
            if (state.frame !== null) {
                view.cancelAnimationFrame(state.frame);
                state.frame = null;
            }
            if (!state.open) return;
            const list = okSeries();
            const sz = canvasSize();
            const hover = chart.paint(canvas, list, analysis, state, view.devicePixelRatio * zoom.scale(doc), sz);
            const canvasW = state.geometry?.w || sz.w;
            const canvasH = state.geometry?.h || sz.h;
            hud.renderTooltip(hover, canvasW, canvasH);
        }

        function describe() {
            const list = okSeries();
            $("fftExport").disabled = !list.length;
            const primary = hud.updateSummary(list);
            hud.renderWarnings();
            hud.renderEmpty(primary);
            hud.renderFocusControl(list);
            hud.renderActiveChips();
            hud.renderMarkerHud();
            syncTimeGate();
            repaint();
        }

        function clearDecayTimer() {
            if (state.decayTimer !== null) {
                view.clearTimeout(state.decayTimer);
                state.decayTimer = null;
            }
        }

        function syncDecayTimer() {
            clearDecayTimer();
            if (!state.open || state.peakHoldMode !== "decay") return;
            if (!okSeries().some((s) => s.peakHoldPower || s.peakHoldMagnitudes)) return;
            state.decayTimer = view.setTimeout(() => {
                state.decayTimer = null;
                if (!state.open || state.peakHoldMode !== "decay") return;
                const active = activeSeries();
                if (!active || !accumulator.decay("decay", undefined, active.name)) return;
                repaint();
                syncDecayTimer();
            }, DECAY_TICK_MS);
        }

        function recomputeLocal() {
            state.series = accumulator.update(state.rawSeries, {
                replay: true,
                sourceMode: state.sourceMode,
                peakHoldMode: state.peakHoldMode,
                averageCount: liveRequest() ? state.averageCount : 1,
                focusedName: activeSeries()?.name || state.focusedName || undefined
            });
            describe();
            syncDecayTimer();
        }

        function layout() {
            const full = state.open && state.maximized;
            wrap.classList.toggle("fft-open", state.open);
            wrap.classList.toggle("fft-maximized", full);
            analysis.invalidateTimeChart();
            invalidateCanvas();
            pane.hidden = !state.open;
            split.hidden = !state.open || full;
            const fftToggle = $("fftToggle");
            fftToggle.setAttribute("aria-pressed", String(state.open));
            fftToggle.classList.toggle("ghost", !state.open);
            const button = $("fftMaximize");
            button.setAttribute("aria-pressed", String(full));
            button.textContent = button.title = t(full ? "lw.fftRestore" : "lw.fftMax");
            button.setAttribute("aria-label", button.title);
            wrap.style.setProperty("--fft-height", state.heightRatio * 100 + "%");
            split.setAttribute("aria-valuenow", String(Math.round(100 * (1 - state.heightRatio))));
            if (!state.open) {
                setSettingsOpen(false);
                setFocusOpen(false);
            } else {
                if (state.settingsOpen) positionSettingsPopup();
                if (state.focusOpen) positionFocusPopup();
            }
        }

        function applyI18n() {
            for (const el of [
                split,
                $("fftToggle"),
                ...pane.querySelectorAll("[data-i18n-title]"),
                ...(settingsPopup ? settingsPopup.querySelectorAll("[data-i18n-title]") : [])
            ]) {
                el.title = t(el.dataset.i18nTitle);
                el.setAttribute("aria-label", el.title);
            }
            if (canvas.dataset.i18nAria) canvas.setAttribute("aria-label", t(canvas.dataset.i18nAria));
            if (activeChips?.dataset.i18nAria) activeChips.setAttribute("aria-label", t(activeChips.dataset.i18nAria));
            state.lastChipsKey = "";
            layout();
            describe();
        }

        function viewSnapshot() {
            return { viewX: state.viewX, viewY: state.viewY, autoY: state.autoY };
        }

        function undoView() {
            if (state.drag || state.boxZoom || state.markerDrag) return;
            const prev = viewHistory.pop();
            if (!prev) return;
            state.viewX = prev.viewX;
            state.viewY = prev.viewY;
            state.autoY = prev.autoY;
            repaint();
        }

        function resetView(record = false) {
            if (record && (state.viewX || state.viewY || !state.autoY)) {
                viewHistory.push(viewSnapshot());
            }
            state.autoY = true;
            state.viewY = state.viewX = state.pointer = state.hoverAxis = state.drag = state.boxZoom = null;
            repaint();
        }

        function cancelRequest() {
            view.clearTimeout(state.timer);
            state.timer = state.inFlight = null;
            state.timerDue = Infinity;
            state.pending = state.urgentPending = false;
        }

        function updateInterval(received) {
            // Allow time for viewport queries and appends on the same Worker. Back
            // off immediately under load and recover gradually after a slow frame.
            const bytes = state.rawSeries.reduce((n, s) => n + (s.magnitudes?.byteLength || 0), 0);
            const roundTrip = received - state.last;
            if (liveRequest()) {
                const stats = analysis.refresh;
                stats.fft++;
                stats.roundTrip = Math.max(stats.roundTrip, roundTrip);
                const end = analysis.getLiveEnd();
                for (const s of state.rawSeries) {
                    if (s.status === "ok" && Number.isFinite(s.analysisRange?.max))
                        stats.lag = Math.max(stats.lag, end - s.analysisRange.max);
                }
            }
            const render = clock.now() - received;
            // Round trip includes time already spent waiting for the host.
            // Keep headroom for the waveform without tripling that latency.
            const target = Math.max(LIVE_INTERVAL_MS, roundTrip * 1.25, 5 * render, bytes / MAX_LIVE_BYTES_PER_MS);
            state.interval = Math.ceil(Math.min(1000, Math.max(target, state.interval * 0.5)));
        }

        function scheduleLive() {
            if (state.inFlight) {
                state.pending = true;
                return;
            }
            schedule(Math.max(0, state.interval - (clock.now() - state.last)));
        }

        function clearResult() {
            clearDecayTimer();
            state.autoSizes.clear();
            state.lastInput = null;
            state.resultEnd = null;
            state.interval = LIVE_INTERVAL_MS;
            state.rawSeries = [];
            state.series = [];
            state.renderCache = null;
            state.error = state.limited = false;
        }

        function cancel() {
            cancelRequest();
            clearDecayTimer();
            hud.dispose();
            accumulator.reset();
            viewHistory.clear();
            state.last = -Infinity;
            state.markers = [];
            clearResult();
            resetView();
            describe();
        }

        function usesLiveData() {
            return !analysis.isFrozen() && (state.sourceMode === "latest" || analysis.isFollowing());
        }

        function liveRequest() {
            return analysis.isRunning() && usesLiveData();
        }

        function welchTarget(moving) {
            return !moving && state.staticWelch && state.averageCount > 1 ? state.averageCount : undefined;
        }

        function key() {
            const moving = liveRequest();
            return JSON.stringify([
                analysis.getHistoryConfig().configKey,
                options(),
                moving,
                welchTarget(moving),
                usesLiveData() ? state.rateBoundary : null
            ]);
        }

        function inputRange() {
            const latest = state.sourceMode === "latest";
            let range = latest ? null : (analysis.getTimeRange() ?? analysis.getBounds());
            if (!latest && range && liveRequest()) {
                // Translate both edges. Display-clock lag must not change the sample budget.
                const max = Math.max(analysis.getBounds()?.max ?? -Infinity, analysis.getLiveEnd());
                if (Number.isFinite(max) && max > range.max) range = { min: max - (range.max - range.min), max };
            }
            const end = state.rateBoundary;
            if (!usesLiveData() || end == null) return range;
            const max = latest ? analysis.getLiveEnd() : range?.max;
            // History queries use inclusive timestamps, including sub-ms probe times.
            const min = end + Math.max(0.0005, Math.abs(end) * Number.EPSILON * 2);
            if (!Number.isFinite(max) || max < min) return undefined;
            return { min: Math.max(range?.min ?? min, min), max };
        }

        function dispatch(urgent = false) {
            if (state.timer !== null && liveRequest()) {
                const stats = analysis.refresh;
                stats.fftDelay = Math.max(stats.fftDelay, clock.now() - state.timerDue);
            }
            state.timer = null;
            state.timerDue = Infinity;
            if (!state.open) return;
            if (state.inFlight) {
                state.pending = true;
                if (urgent) state.urgentPending = true;
                return;
            }
            state.pending = state.urgentPending = false;
            const { names } = analysis.getHistoryConfig();
            const range = inputRange();
            if (!names.length || range === undefined || (!range && state.sourceMode === "viewport")) {
                clearResult();
                describe();
                return;
            }
            const revision = analysis.getDataRevision();
            const prev = state.lastInput;
            const moving = liveRequest();
            if (
                !urgent &&
                prev &&
                !state.error &&
                revision !== undefined &&
                prev.moving === moving &&
                prev.revision === revision &&
                prev.min === range?.min &&
                prev.max === range?.max
            )
                return;
            const requestOptions = options();
            if (!moving || !prev?.moving || state.fftSize !== "auto") state.autoSizes.clear();
            if (moving && state.fftSize === "auto") requestOptions.autoSizes = [...state.autoSizes];
            else if (moving) requestOptions.live = true;
            const target = welchTarget(moving);
            if (target) {
                requestOptions.welch = true;
                requestOptions.welchTarget = target;
            }
            state.lastInput = { moving, revision, min: range?.min, max: range?.max };
            const request = {
                type: "chartFft",
                requestId: ++state.seq,
                configKey: key(),
                names,
                range,
                snapshotId: analysis.getSnapshotId(),
                historyRevision: analysis.getHistoryRevision(),
                options: requestOptions
            };
            // New status messages can overtake this reply. Judge it against the edge we requested.
            state.inFlight = { ...request, liveEnd: moving ? (range?.max ?? analysis.getLiveEnd()) : null };
            state.last = clock.now();
            if (!state.series.length) describe();
            analysis.post(request);
        }

        function schedule(delay, urgent = false, debounce = false) {
            if (urgent) state.urgentPending = true;
            if (state.pending && state.inFlight) return;
            const now = clock.now();
            const due = now + Math.max(0, delay);
            // Reuse only a future wakeup. A late timer must not block fresh history messages.
            if (!urgent && !debounce && state.timer !== null && state.timerDue > now && state.timerDue <= due) return;
            view.clearTimeout(state.timer);
            if (delay > 0) {
                state.timerDue = due;
                state.timer = view.setTimeout(() => dispatch(urgent), delay);
            } else {
                dispatch(urgent);
            }
        }

        function refresh() {
            clearResult();
            schedule(0, true);
            describe();
        }

        function softRefresh() {
            state.lastInput = null;
            state.interval = LIVE_INTERVAL_MS;
            state.error = false;
            schedule(0, true);
            if (!state.series.length) describe();
        }

        function onResult(m) {
            const req = state.inFlight;
            if (
                !req ||
                m.requestId !== req.requestId ||
                m.historyRevision !== req.historyRevision ||
                (m.snapshotId ?? null) !== (req.snapshotId ?? null) ||
                (m.configKey !== undefined && m.configKey !== req.configKey)
            )
                return;
            state.inFlight = null;
            const received = clock.now();
            if (
                req.configKey === key() &&
                req.historyRevision === analysis.getHistoryRevision() &&
                req.snapshotId === analysis.getSnapshotId()
            ) {
                state.error = !!m.error;
                state.resultEnd = req.liveEnd;
                state.rawSeries = m.error ? [] : transport.decodeFft(m.series);
                // A broken tail is not a first frame. Keep each channel's last
                // successful size so a short read cannot trigger a long lookback.
                if (req.options.autoSizes) {
                    for (const s of state.rawSeries) {
                        if (s.status === "ok") state.autoSizes.set(s.name, s.fftSize);
                    }
                }
                const okRaw = state.rawSeries.filter((s) => s.status === "ok");
                const activeName =
                    (state.hoverName && okRaw.find((s) => s.name === state.hoverName)?.name) ||
                    (state.focusedName && okRaw.find((s) => s.name === state.focusedName)?.name) ||
                    okRaw[0]?.name;
                state.series = m.error
                    ? []
                    : accumulator.update(state.rawSeries, {
                          inspect: analysis.isFrozen() || !analysis.isFollowing(),
                          sourceMode: state.sourceMode,
                          peakHoldMode: state.peakHoldMode,
                          averageCount: liveRequest() ? state.averageCount : 1,
                          focusedName: activeName
                      });
                state.limited = !!m.seriesLimitReached;
                describe();
                syncDecayTimer();
                updateInterval(received);
            }
            if (state.pending) {
                const urgent = state.urgentPending;
                state.pending = state.urgentPending = false;
                if (urgent) dispatch(true);
                else scheduleLive();
            }
        }

        analysis.subscribe((reason, value) => {
            if (reason === "hover") {
                const next = value || null;
                if (state.hoverName === next) return;
                state.hoverName = next;
                if (state.open) {
                    const list = okSeries();
                    if (state.peakHoldMode === "decay") {
                        const active = activeSeries(list);
                        if (active) accumulator.decay("decay", undefined, active.name);
                    }
                    hud.updateSummary(list);
                    hud.renderActiveChips();
                    hud.renderFocusControl(list);
                    hud.renderMarkerHud();
                    schedulePaint();
                }
                return;
            }
            if (reason === "clear") {
                state.rateBoundary = null;
                state.restartPending = false;
            }
            // Leave stopped captures and snapshots inspectable. Start a fresh
            // live window on resume, even if FFT was closed during the change.
            if ((reason === "run" || reason === "rate") && !analysis.isRunning()) {
                state.restartPending = true;
                if (reason === "rate") return;
            }
            if (reason === "rate" || (reason === "run" && analysis.isRunning() && state.restartPending)) {
                state.restartPending = false;
                const end = analysis.getLiveEnd();
                if (!Number.isFinite(end)) return;
                state.rateBoundary = end;
                if (state.open && usesLiveData()) {
                    accumulator.reset();
                    viewHistory.clear();
                    resetView();
                    refresh();
                }
                return;
            }
            if (!state.open) return;
            if (reason === "gain" || reason === "style") {
                hud.renderFocusControl(okSeries());
                hud.renderMarkerHud();
                repaint();
                return;
            }
            if (reason === "reset" || reason === "clear") {
                cancel();
                return;
            }
            if (
                reason === "freeze" ||
                (state.inFlight && state.inFlight.historyRevision !== analysis.getHistoryRevision())
            ) {
                cancelRequest();
                accumulator.reset();
                dispatch(true);
                return;
            }
            if (reason === "config" || reason === "visibility") {
                accumulator.reset();
                refresh();
                return;
            }
            if ((reason === "historyStatus" || reason === "run") && analysis.isFrozen()) return;
            if (reason === "viewport" && state.sourceMode === "latest") return;
            if (reason === "historyStatus" && state.sourceMode === "viewport" && !analysis.isFollowing()) {
                // A completed historical window is independent of new samples at the live edge.
                const range = analysis.getTimeRange(),
                    bounds = analysis.getBounds();
                if (state.series.length && range && bounds && range.max < bounds.max) return;
            }
            if (reason === "run" || liveRequest()) scheduleLive();
            else if (reason === "viewport") schedule(120, false, true);
            else if (reason === "historyStatus" && state.timer === null) scheduleLive();
        });

        function toggle() {
            state.open = !state.open;
            layout();
            if (state.open) dispatch();
            else cancel();
            save();
        }
        $("fftToggle").addEventListener("click", toggle);
        $("fftMaximize").addEventListener("click", () => {
            state.maximized = !state.maximized;
            layout();
            repaint();
            save();
        });

        function resize(ratio) {
            const height = wrap.clientHeight;
            const available = height - split.offsetHeight;
            const minPane = 140;
            const minTime = 160;
            state.heightRatio =
                height && available >= minPane + minTime
                    ? clamp(ratio, minPane / height, (available - minTime) / height)
                    : clamp(ratio, 0.15, 0.85);
            layout();
        }
        split.addEventListener("keydown", (e) => {
            if (!["ArrowUp", "ArrowDown"].includes(e.key)) return;
            e.preventDefault();
            resize(state.heightRatio + (e.key === "ArrowUp" ? 0.05 : -0.05));
            save();
        });
        split.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            split.setPointerCapture?.(e.pointerId);
            state.resize = { id: e.pointerId, y: zoom.coordinate(e.clientY, doc), ratio: state.heightRatio };
        });
        split.addEventListener("pointermove", (e) => {
            const r = state.resize;
            if (r && r.id === e.pointerId)
                resize(r.ratio + (r.y - zoom.coordinate(e.clientY, doc)) / (wrap.clientHeight || 1));
        });
        function endResize(e) {
            if (state.resize && state.resize.id === e.pointerId) {
                state.resize = null;
                save();
            }
        }
        for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
            split.addEventListener(type, endResize);

        function range(axis, offset, factor, domain) {
            const width = (axis.max - axis.min) * factor;
            if (width <= Math.max(Math.abs(axis.min), Math.abs(axis.max)) * 1e-10 || !Number.isFinite(width))
                return axis;
            if (domain && width >= domain.max - domain.min) return domain;
            const start = axis.min + offset * (axis.max - axis.min);
            const min = domain ? clamp(start, domain.min, domain.max - width) : start;
            return { min, max: min + width };
        }

        function freqAtX(xPx, g, useSnap = false) {
            const inverse = g.log ? (v) => 10 ** v : (v) => v;
            const clampedPx = clamp(xPx, g.padL, g.padL + g.pw);
            const pos = g.x.min + ((clampedPx - g.padL) / g.pw) * (g.x.max - g.x.min);
            const rawHz = inverse(pos);
            const focused = focusedSeries();
            if (!focused) return rawHz;
            if (fftAnalysis.markerBin(focused, rawHz, g.log) === null) return rawHz;
            if (useSnap && state.snapPeak) {
                const max = state.renderCache?.curves.find((c) => c.focused)?.globalMax;
                const snapped = fftAnalysis.snapBin(focused, rawHz, g.x, g.pw, g.log, 8, max);
                if (snapped?.snapped) return snapped.freqHz;
            }
            return clamp(rawHz, g.log ? focused.df : 0, focused.nyquistHz);
        }

        function hitMarkerIndex(p, g) {
            if (!g?.markerHits?.length) return -1;
            for (const hit of g.markerHits) {
                if (p.x >= hit.left && p.x <= hit.right && p.y >= hit.top && p.y <= hit.bottom) return hit.index;
                if (Math.abs(p.x - hit.x) <= 6 && p.y >= g.padT && p.y <= g.padT + g.ph) return hit.index;
            }
            return -1;
        }

        function hitPeakBadge(p, g) {
            if (!g?.peakHits?.length) return null;
            for (const hit of g.peakHits) {
                if (p.x >= hit.left && p.x <= hit.right && p.y >= hit.top && p.y <= hit.bottom) return hit;
            }
            return null;
        }

        function plotArea(p, g) {
            if (!g) return "none";
            if (p.x >= g.padL && p.x <= g.padL + g.pw && p.y >= g.padT && p.y <= g.padT + g.ph) return "plot";
            if (p.x >= 0 && p.x < g.padL && p.y >= g.padT && p.y <= g.padT + g.ph) return "y";
            if (p.x >= g.padL && p.x <= g.padL + g.pw && p.y > g.padT + g.ph && p.y <= g.h) return "x";
            return "none";
        }

        function updateCursor(p, g, shiftKey) {
            if (!g || !p) {
                state.hoverAxis = null;
                canvas.style.cursor = "default";
                return;
            }
            if (hitMarkerIndex(p, g) >= 0) {
                state.hoverAxis = null;
                canvas.style.cursor = "grab";
                return;
            }
            if (!shiftKey && hitPeakBadge(p, g)) {
                state.hoverAxis = null;
                canvas.style.cursor = "pointer";
                return;
            }
            const area = plotArea(p, g);
            state.hoverAxis = area === "x" || area === "y" ? area : null;
            canvas.style.cursor =
                area === "plot"
                    ? shiftKey
                        ? "zoom-in"
                        : "crosshair"
                    : area === "x"
                      ? "ew-resize"
                      : area === "y"
                        ? "ns-resize"
                        : "default";
        }

        function placeMarkerAtFreq(freqHz, log, slot = -1) {
            if (!Number.isFinite(freqHz)) return;
            const now = clock.now();
            if (!state.preClickMarkers || now - state.preClickMarkers.at >= 450) {
                state.preClickMarkers = { at: now, list: state.markers.map((m) => ({ ...m })) };
            } else {
                state.preClickMarkers.at = now;
            }
            if (slot === 0) {
                if (state.markers.length === 0) state.markers.push({ freqHz });
                else state.markers[0] = { freqHz };
            } else if (slot === 1) {
                if (state.markers.length === 0) state.markers.push({ freqHz });
                else if (state.markers.length === 1) state.markers.push({ freqHz });
                else state.markers[1] = { freqHz };
            } else if (state.markers.length < 2) {
                state.markers.push({ freqHz });
            } else {
                const idx = fftAnalysis.nearestMarkerIndex(state.markers, freqHz, log);
                state.markers[idx >= 0 ? idx : 0] = { freqHz };
            }
            hud.renderMarkerHud();
            repaint();
        }

        function placeMarkerAt(xPx, g) {
            placeMarkerAtFreq(freqAtX(xPx, g, true), g.log);
        }

        canvas.addEventListener(
            "wheel",
            (e) => {
                const g = state.geometry;
                if (!g || e.ctrlKey || e.metaKey || !Number.isFinite(e.deltaY) || !e.deltaY) return;
                const p = zoom.point(e, canvas);
                const area = plotArea(p, g);
                if (area === "none") return;
                e.preventDefault();
                viewHistory.pushWheel(viewSnapshot(), clock.now(), 400);
                const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1;
                const factor = Math.exp(clamp(e.deltaY * unit * 0.0015, -4, 4));
                if (area === "y" || (area === "plot" && e.shiftKey)) {
                    state.autoY = false;
                    state.viewY = range(g.y, (1 - (p.y - g.padT) / g.ph) * (1 - factor), factor);
                } else {
                    state.viewX = range(g.x, ((p.x - g.padL) / g.pw) * (1 - factor), factor, g.domain);
                }
                state.pointer = p;
                repaint();
            },
            { passive: false }
        );

        canvas.addEventListener("dblclick", () => {
            if (state.preClickMarkers && clock.now() - state.preClickMarkers.at < 450) {
                state.markers = state.preClickMarkers.list;
                state.preClickMarkers = null;
                hud.renderMarkerHud();
            }
            resetView(true);
        });

        canvas.addEventListener("contextmenu", (e) => {
            if (!state.markers.length) return;
            e.preventDefault();
            state.markers = [];
            hud.renderMarkerHud();
            repaint();
        });

        canvas.addEventListener("pointerdown", (e) => {
            if (e.button !== 0 || !state.geometry) return;
            const g = state.geometry;
            const p = zoom.point(e, canvas);
            canvas.focus?.({ preventScroll: true });
            const mIdx = hitMarkerIndex(p, g);
            if (mIdx >= 0 && !e.shiftKey) {
                canvas.setPointerCapture?.(e.pointerId);
                state.markerDrag = { id: e.pointerId, index: mIdx, g };
                canvas.style.cursor = "grabbing";
                return;
            }
            if (plotArea(p, g) !== "plot") return;
            canvas.setPointerCapture?.(e.pointerId);
            const peakHit = hitPeakBadge(p, g);
            const startView = viewSnapshot();
            if (e.shiftKey) {
                state.boxZoom = { id: e.pointerId, x0: p.x, y0: p.y, x1: p.x, y1: p.y, g, peakHit, startView };
                canvas.style.cursor = "zoom-in";
                repaint();
                return;
            }
            state.drag = { ...p, id: e.pointerId, g, peakHit, startView, moved: false, movedX: false, movedY: false };
        });

        canvas.addEventListener("pointermove", (e) => {
            const p = (state.pointer = zoom.point(e, canvas));
            const g = state.geometry;
            if (state.boxZoom && state.boxZoom.id === e.pointerId && g) {
                state.boxZoom.x1 = clamp(p.x, g.padL, g.padL + g.pw);
                state.boxZoom.y1 = clamp(p.y, g.padT, g.padT + g.ph);
                schedulePaint();
                return;
            }
            if (state.markerDrag && state.markerDrag.id === e.pointerId && g) {
                const freqHz = freqAtX(p.x, g, !e.altKey);
                state.markers[state.markerDrag.index] = { freqHz };
                hud.renderMarkerHud();
                schedulePaint();
                return;
            }
            const d = state.drag;
            if (d && d.id === e.pointerId) {
                const dx = p.x - d.x;
                const dy = p.y - d.y;
                const moveX = Math.abs(dx) >= 3;
                const moveY = Math.abs(dy) >= 3;
                if (moveX || d.movedX) {
                    d.moved = d.movedX = true;
                    state.viewX = range(d.g.x, -dx / d.g.pw, 1, d.g.domain);
                }
                if (moveY || d.movedY) {
                    d.moved = d.movedY = true;
                    state.autoY = false;
                    state.viewY = range(d.g.y, dy / d.g.ph, 1);
                }
                if (d.moved) canvas.style.cursor = "grabbing";
                schedulePaint();
                return;
            }
            updateCursor(p, g, e.shiftKey);
            schedulePaint();
        });

        function finishPointer(e, committed) {
            if (state.boxZoom && state.boxZoom.id === e.pointerId) {
                const box = state.boxZoom;
                state.boxZoom = null;
                if (committed && Math.abs(box.x1 - box.x0) >= 8 && Math.abs(box.y1 - box.y0) >= 8) {
                    viewHistory.push(box.startView);
                    const { g } = box;
                    const xLo = Math.min(box.x0, box.x1);
                    const xHi = Math.max(box.x0, box.x1);
                    const yTop = Math.min(box.y0, box.y1);
                    const yBot = Math.max(box.y0, box.y1);
                    const xSpan = g.x.max - g.x.min;
                    const ySpan = g.y.max - g.y.min;
                    state.viewX = {
                        min: g.x.min + ((xLo - g.padL) / g.pw) * xSpan,
                        max: g.x.min + ((xHi - g.padL) / g.pw) * xSpan
                    };
                    state.viewY = {
                        min: g.y.max - ((yBot - g.padT) / g.ph) * ySpan,
                        max: g.y.max - ((yTop - g.padT) / g.ph) * ySpan
                    };
                    state.autoY = false;
                } else if (committed && box.peakHit && Math.abs(box.x1 - box.x0) < 4 && Math.abs(box.y1 - box.y0) < 4) {
                    updateCursor(zoom.point(e, canvas), state.geometry, e.shiftKey);
                    placeMarkerAtFreq(box.peakHit.freqHz, box.g.log, 1);
                    return;
                }
                updateCursor(committed ? zoom.point(e, canvas) : null, state.geometry, e.shiftKey);
                repaint();
                return;
            }
            if (state.markerDrag && state.markerDrag.id === e.pointerId) {
                state.markerDrag = null;
                updateCursor(committed ? zoom.point(e, canvas) : null, state.geometry, e.shiftKey);
                repaint();
                return;
            }
            if (state.drag && state.drag.id === e.pointerId) {
                const d = state.drag;
                state.drag = null;
                updateCursor(committed ? zoom.point(e, canvas) : null, state.geometry, e.shiftKey);
                if (committed && d.moved) {
                    viewHistory.push(d.startView);
                    repaint();
                } else if (committed && !d.moved && state.geometry) {
                    if (d.peakHit) placeMarkerAtFreq(d.peakHit.freqHz, state.geometry.log, 0);
                    else placeMarkerAt(d.x, state.geometry);
                } else repaint();
            }
        }

        canvas.addEventListener("pointerup", (e) => finishPointer(e, true));
        for (const type of ["pointercancel", "lostpointercapture"]) {
            canvas.addEventListener(type, (e) => finishPointer(e, false));
        }
        canvas.addEventListener("pointerleave", () => {
            if (state.drag || state.boxZoom || state.markerDrag) return;
            state.pointer = null;
            state.hoverAxis = null;
            canvas.style.cursor = "default";
            repaint();
        });

        canvas.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && state.markers.length) {
                e.preventDefault();
                e.stopPropagation();
                state.markers = [];
                hud.renderMarkerHud();
                repaint();
                return;
            }
            const k = e.key.toLowerCase();
            if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
                if (k === "z") {
                    e.preventDefault();
                    undoView();
                    return;
                }
                if (k === "c" && !view.getSelection?.()?.toString?.()) {
                    if (copyReport()) e.preventDefault();
                    return;
                }
            }
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            const peakKeyMap = { 1: 0, 2: 1, 3: 2, "!": 0, "@": 1, "#": 2 };
            const codePeakMap = { Digit1: 0, Digit2: 1, Digit3: 2 };
            const peakIdx = Object.hasOwn(peakKeyMap, e.key)
                ? peakKeyMap[e.key]
                : Object.hasOwn(codePeakMap, e.code)
                  ? codePeakMap[e.code]
                  : -1;
            if (peakIdx >= 0) {
                const focused = activeSeries();
                const peak = focused?.peaks?.[peakIdx];
                if (peak) {
                    e.preventDefault();
                    placeMarkerAtFreq(peak.freqHz, state.xScale === "log", e.shiftKey ? 1 : 0);
                }
                return;
            }
            if (k === "r" || k === "0") {
                e.preventDefault();
                resetView(true);
            } else if (k === "h") {
                e.preventDefault();
                state.peakHoldMode = state.peakHoldMode === "off" ? state.lastHoldMode : "off";
                if (state.peakHoldMode === "off") accumulator.clearHold();
                recomputeLocal();
                syncHoldControls();
                save();
            } else if (k === "l") {
                e.preventDefault();
                state.xScale = state.xScale === "log" ? "linear" : "log";
                syncSegmented("xScale");
                viewHistory.clear();
                resetView();
                hud.renderMarkerHud();
                save();
            } else if (k === "c" && !e.shiftKey) {
                if (copyReport()) e.preventDefault();
            }
        });

        if (view.ResizeObserver) {
            new view.ResizeObserver(() => {
                invalidateCanvas();
                if (state.settingsOpen) positionSettingsPopup();
                if (state.focusOpen) positionFocusPopup();
                repaint();
            }).observe(canvas);
        }
        if (view.MutationObserver) {
            const themeSignature = () =>
                (doc.body?.className || "") +
                "\0" +
                (doc.body?.getAttribute?.("style") || "") +
                "\0" +
                (doc.documentElement?.getAttribute?.("style") || "");
            let lastTheme = themeSignature();
            const observer = new view.MutationObserver(() => {
                const next = themeSignature();
                if (next === lastTheme) return;
                lastTheme = next;
                repaint();
            });
            for (const el of [doc.body, doc.documentElement])
                observer.observe(el, { attributes: true, attributeFilter: ["class", "style"] });
        }

        function spectrumSnapshot() {
            const list = okSeries();
            return list.length ? fftCsv.snapshot(list, activeSeries(list).name, state, analysis) : null;
        }

        applyI18n();
        return { spectrumSnapshot, saved, onResult, applyI18n, isMaximized: () => state.open && state.maximized };
    }

    return { create };
});
