"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports)
        module.exports = factory(
            require("./fftChart"),
            require("./fftEngine"),
            require("./fftAnalysis"),
            require("./chartTransport"),
            require("../pageZoom")
        );
    else
        root.EmberProbeFftController = factory(
            root.EmberProbeFftChart,
            root.EmberProbeFftEngine,
            root.EmberProbeFftAnalysis,
            root.EmberProbeChartTransport,
            root.EmberProbePageZoom
        );
})(globalThis, function (chart, engine, fftAnalysis, transport, zoom) {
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
        yMode: ["db", "linear", "rms"],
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
        const settingsToggle = $("fftSettingsToggle");
        const settingsPopup = $("fftSettingsPopup");
        const clearHoldBtn = $("fftClearHold");
        const accumulator = fftAnalysis.createTraceAccumulator(clock);

        const state = {
            open: initial?.open === true,
            maximized: initial?.maximized === true,
            heightRatio: Number.isFinite(initial?.heightRatio) ? clamp(initial.heightRatio, 0.15, 0.85) : 0.46,
            removeDc: initial?.removeDc !== false,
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
            lastTooltipKey: "",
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
                    accumulator.reset();
                    recomputeLocal();
                    save();
                    return;
                }
                accumulator.reset();
                if (key === "sourceMode") {
                    resetView();
                } else {
                    state.autoY = true;
                    state.viewY = null;
                }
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
                if (key === "yMode") {
                    state.autoY = true;
                    state.viewY = null;
                    repaint();
                } else {
                    resetView();
                }
                renderMarkerHud();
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
        bindSwitch("fftShowPeaks", "showPeaks", () => repaint());
        bindSwitch("fftSnapPeak", "snapPeak", () => repaint());
        bindSwitch("fftHarmonics", "showHarmonics", () => repaint());
        bindSwitch("fftShowGate", "showTimeGate", () => syncTimeGate());

        function syncHoldControls() {
            const active = state.peakHoldMode !== "off";
            if (selectControls.peakHoldMode) selectControls.peakHoldMode.value = state.peakHoldMode;
            if (clearHoldBtn) clearHoldBtn.disabled = !active;
        }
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
                showPeaks,
                snapPeak,
                showHarmonics,
                showTimeGate,
                ...options()
            };
        }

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

        function evaluateMarker(marker, focused) {
            if (!focused) return null;
            const mags = focused.displayMagnitudes || focused.magnitudes;
            const last = mags.length - 1;
            const bin = fftAnalysis.markerBin(focused, marker.freqHz, state.xScale === "log");
            if (bin === null) return { freqHz: marker.freqHz, amplitude: null, db: null, bin };
            const gain = analysis.getGain(focused.name);
            const amp = engine.scaleAmplitude(mags[bin], gain, state.yMode === "rms", bin === 0 || bin === last);
            const dbVal = engine.toDb(amp);
            return { freqHz: marker.freqHz, amplitude: amp, db: dbVal, bin };
        }

        function renderMarkerHud() {
            if (!markerHud) return;
            const focused = activeSeries();
            if (!state.open || !focused || !state.markers.length) {
                markerHud.hidden = true;
                state.lastMarkerHudKey = "";
                return;
            }
            markerHud.hidden = false;
            if (!state.markerHudParts) {
                markerHud.replaceChildren();
                const itemsWrap = doc.createElement("div");
                itemsWrap.className = "fft-marker-items";
                const clearBtn = doc.createElement("button");
                clearBtn.type = "button";
                clearBtn.className = "fft-marker-clear";
                clearBtn.textContent = "×";
                clearBtn.addEventListener("click", () => {
                    state.markers = [];
                    renderMarkerHud();
                    repaint();
                });
                markerHud.append(itemsWrap, clearBtn);
                state.markerHudParts = { itemsWrap, clearBtn };
            }
            const { itemsWrap, clearBtn } = state.markerHudParts;
            const clearLabel = t("lw.fftClearMarkers");
            if (clearBtn.title !== clearLabel) {
                clearBtn.title = clearLabel;
                clearBtn.setAttribute("aria-label", clearLabel);
            }
            const evaluated = state.markers.map((m) => evaluateMarker(m, focused)).filter(Boolean);
            const fmtVal = (ev) =>
                ev.bin === null ? "—" : chart.amplitude(state.yMode === "db" ? ev.db : ev.amplitude, state.yMode);
            const partsList = evaluated.map((ev, idx) => [
                "M" + (idx + 1),
                " " + chart.frequency(ev.freqHz) + " · " + fmtVal(ev)
            ]);
            let deltaText = "";
            if (evaluated.length === 2) {
                const delta = fftAnalysis.computeMarkerDelta(evaluated[0], evaluated[1]);
                const parts = ["Δf " + (delta.df > 0 ? "+" : "") + chart.frequency(delta.df)];
                if (delta.periodSec !== null) parts.push("(" + chart.period(delta.periodSec) + ")");
                if (delta.ratio !== null && delta.ratio > 0) parts.push(fftAnalysis.scalar(delta.ratio) + "×");
                if (state.yMode === "db" && delta.dDb !== null) parts.push("Δ " + fftAnalysis.formatDeltaDb(delta.dDb));
                else if (delta.dAmp !== null)
                    parts.push("Δ " + (delta.dAmp > 0 ? "+" : "") + fftAnalysis.scalar(delta.dAmp));
                deltaText = parts.join(" · ");
            }
            const hudKey = JSON.stringify([partsList, deltaText]);
            if (hudKey === state.lastMarkerHudKey) return;
            state.lastMarkerHudKey = hudKey;
            itemsWrap.replaceChildren();
            for (const [tagText, bodyText] of partsList) {
                const seg = doc.createElement("span");
                const tag = doc.createElement("span");
                tag.className = "fft-marker-tag";
                tag.textContent = tagText;
                seg.append(tag, bodyText);
                itemsWrap.append(seg);
            }
            if (deltaText) {
                const dEl = doc.createElement("span");
                dEl.className = "fft-marker-delta";
                dEl.textContent = deltaText;
                itemsWrap.append(dEl);
            }
        }

        function shortLabels(list) {
            const displays = list.map((s) => analysis.displayName(s.name));
            const uniqueShort = view.EmberProbeRuntime?.uniqueShortVariableNames;
            if (typeof uniqueShort === "function") return uniqueShort(displays);
            return displays.map((display) => {
                const idx = Math.max(display.lastIndexOf("."), display.lastIndexOf("::"));
                return idx >= 0 ? display.slice(idx) : display;
            });
        }

        function renderFocusControl(list) {
            if (!focusBtn || !focusPopup) return;
            if (!state.open || !list.length) {
                focusBtn.hidden = true;
                setFocusOpen(false);
                if (state.focusOrderKey) {
                    focusPopup.replaceChildren();
                    state.focusOptionButtons.clear();
                    state.focusOrderKey = "";
                }
                return;
            }
            const focused = focusedSeries(list);
            state.focusedName = focused.name;
            const displayed = activeSeries(list);
            const multi = list.length > 1;
            const labels = shortLabels(list);
            const displayedIdx = list.findIndex((s) => s.name === displayed.name);
            const displayedDisplay = analysis.displayName(displayed.name);
            const displayedShort = labels[displayedIdx] || displayedDisplay;
            const displayedColor = analysis.styleFor(displayed.name).color;
            const hint = t("lw.fftFocusChannel");
            const btnTitle = multi ? displayedDisplay + " — " + hint : displayedDisplay;

            focusBtn.hidden = false;
            focusBtn.disabled = !multi;
            if (multi) focusBtn.setAttribute("aria-haspopup", "listbox");
            else {
                focusBtn.removeAttribute("aria-haspopup");
                setFocusOpen(false);
            }
            if (focusBtn.title !== btnTitle) {
                focusBtn.title = btnTitle;
                focusBtn.setAttribute("aria-label", btnTitle);
            }
            const dotEl = focusBtn.querySelector(".fft-focus-dot");
            const nameEl = focusBtn.querySelector(".fft-focus-name");
            if (dotEl && dotEl.style.background !== displayedColor) dotEl.style.background = displayedColor;
            if (nameEl && nameEl.textContent !== displayedShort) nameEl.textContent = displayedShort;

            const orderKey = list.map((s) => s.name).join("\0");
            if (orderKey !== state.focusOrderKey) {
                state.focusOrderKey = orderKey;
                state.focusOptionButtons.clear();
                focusPopup.replaceChildren();
                for (const s of list) {
                    const name = s.name;
                    const opt = doc.createElement("button");
                    opt.type = "button";
                    opt.className = "fft-focus-option";
                    opt.setAttribute("role", "option");
                    opt.dataset.seriesName = name;
                    const dot = doc.createElement("span");
                    dot.className = "fft-focus-dot";
                    const label = doc.createElement("span");
                    label.className = "fft-focus-option-name";
                    const check = doc.createElement("span");
                    check.className = "fft-focus-check";
                    check.setAttribute("aria-hidden", "true");
                    opt.append(dot, label, check);
                    opt.addEventListener("click", () => {
                        setFocusOpen(false, true);
                        if (state.focusedName === name) return;
                        state.focusedName = name;
                        describe();
                    });
                    focusPopup.append(opt);
                    state.focusOptionButtons.set(name, { opt, dot, label, check });
                }
            }
            for (const s of list) {
                const entry = state.focusOptionButtons.get(s.name);
                if (!entry) continue;
                const displayName = analysis.displayName(s.name);
                const color = analysis.styleFor(s.name).color;
                const selected = s.name === focused.name;
                const selectedStr = String(selected);
                if (entry.opt.getAttribute("aria-selected") !== selectedStr)
                    entry.opt.setAttribute("aria-selected", selectedStr);
                if (entry.opt.title !== displayName) entry.opt.title = displayName;
                if (entry.dot.style.background !== color) entry.dot.style.background = color;
                if (entry.label.textContent !== displayName) entry.label.textContent = displayName;
                const checkText = selected ? "✓" : "";
                if (entry.check.textContent !== checkText) entry.check.textContent = checkText;
            }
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
            const hover = chart.paint(canvas, list, analysis, state, view.devicePixelRatio * zoom.scale(doc));
            tooltip.hidden = !hover;
            if (!hover) {
                state.lastTooltipKey = "";
                return;
            }

            const headText = "f = " + chart.frequency(hover.freqHz) + " · T = " + chart.period(hover.periodSec);
            const snappedText = hover.snapped ? t("lw.fftSnapped") : "";
            const holdLabel = t("lw.fftHoldLabel");
            const rows = hover.items.map((item) => {
                const valText = chart.amplitude(state.yMode === "db" ? item.db : item.amplitude, state.yMode);
                const subText =
                    item.holdAmplitude !== null && state.peakHoldMode !== "off"
                        ? holdLabel +
                          " " +
                          chart.amplitude(state.yMode === "db" ? item.holdDb : item.holdAmplitude, state.yMode)
                        : state.yMode === "db"
                          ? chart.amplitude(item.amplitude, "linear")
                          : chart.amplitude(item.db, "db");
                return [item.color, item.displayName, valText, subText];
            });
            const tipKey = JSON.stringify([headText, snappedText, rows]);
            if (tipKey !== state.lastTooltipKey) {
                state.lastTooltipKey = tipKey;
                tooltip.replaceChildren();
                const head = doc.createElement("div");
                head.className = "fft-tooltip-head";
                head.textContent = headText;
                if (snappedText) {
                    const badge = doc.createElement("span");
                    badge.className = "fft-tooltip-snap";
                    badge.textContent = snappedText;
                    head.append(badge);
                }
                tooltip.append(head);
                for (const [color, displayName, valText, subText] of rows) {
                    const row = doc.createElement("div");
                    row.className = "fft-tooltip-row";
                    row.style.borderLeftColor = color;
                    const nameEl = doc.createElement("span");
                    nameEl.className = "fft-tooltip-name";
                    nameEl.textContent = displayName;
                    const valEl = doc.createElement("span");
                    valEl.className = "fft-tooltip-val";
                    valEl.textContent = valText;
                    const subEl = doc.createElement("span");
                    subEl.className = "fft-tooltip-sub";
                    subEl.textContent = subText;
                    row.append(nameEl, valEl, subEl);
                    tooltip.append(row);
                }
                state.tooltipWidth = tooltip.offsetWidth;
                state.tooltipHeight = tooltip.offsetHeight;
            }
            const { x, y } = state.pointer;
            const anchorX = Number.isFinite(hover.crossX) ? hover.crossX : x;
            const canvasW = state.geometry?.w || canvas.clientWidth;
            const canvasH = state.geometry?.h || canvas.clientHeight;
            const tipW = state.tooltipWidth || tooltip.offsetWidth;
            const tipH = state.tooltipHeight || tooltip.offsetHeight;
            tooltip.style.left = Math.max(4, anchorX + tipW + 16 > canvasW ? anchorX - tipW - 12 : anchorX + 12) + "px";
            tooltip.style.top = Math.max(4, Math.min(y + 10, canvasH - tipH - 4)) + "px";
        }

        function updateSummary(list = okSeries()) {
            const primary = activeSeries(list);
            const summary = $("fftSummary");
            const hz = chart.frequency;

            if (primary) {
                const peakText = primary.peaks?.length ? hz(primary.peaks[0].freqHz) : "—";
                const dfText = hz(primary.df);
                const fsText = hz(primary.sampleRateHz);
                const mnText = primary.sampleCount + "/" + primary.fftSize;
                const titleText =
                    analysis.displayName(primary.name) +
                    " · P1 " +
                    peakText +
                    " · f_s " +
                    fsText +
                    " · Δf " +
                    dfText +
                    " · " +
                    mnText +
                    " · " +
                    chart.period(primary.sampleCount / primary.sampleRateHz);
                const summaryKey = titleText;
                if (summaryKey !== state.lastSummaryKey) {
                    state.lastSummaryKey = summaryKey;
                    if (!state.summaryNodes) {
                        summary.replaceChildren();
                        const makeStat = (label, extraClass = "") => {
                            if (summary.childNodes.length) {
                                const sep = doc.createElement("span");
                                sep.className = "fft-sep" + (extraClass ? " " + extraClass : "");
                                sep.textContent = "·";
                                summary.append(sep);
                            }
                            const stat = doc.createElement("span");
                            stat.className = "fft-stat" + (extraClass ? " " + extraClass : "");
                            if (label) stat.append(label + " ");
                            const b = doc.createElement("b");
                            stat.append(b);
                            summary.append(stat);
                            return b;
                        };
                        state.summaryNodes = {
                            p1: makeStat("P1", "fft-stat-p1"),
                            df: makeStat("Δf", "fft-stat-df"),
                            fs: makeStat("f_s", "fft-stat-fs fft-stat-secondary"),
                            mn: makeStat("", "fft-stat-mn fft-stat-secondary")
                        };
                    }
                    state.summaryNodes.p1.textContent = peakText;
                    state.summaryNodes.df.textContent = dfText;
                    state.summaryNodes.fs.textContent = fsText;
                    state.summaryNodes.mn.textContent = mnText;
                    summary.title = titleText;
                }
            } else if (state.lastSummaryKey !== "") {
                state.lastSummaryKey = "";
                state.summaryNodes = null;
                summary.replaceChildren();
                summary.title = "";
            }
            return primary;
        }

        function describe() {
            const list = okSeries();
            const primary = updateSummary(list);
            const warnings = $("fftWarnings");
            const empty = $("fftEmpty");

            const notices = [];
            function addNotice(key, strong = false) {
                notices.push({ text: t(key), strong });
            }
            if (state.series.some((s) => s.highJitter || s.jitterRatio > 0.5)) addNotice("lw.fftJitter", true);
            else if (state.series.some((s) => s.resampled)) addNotice("lw.fftResampled");
            if (state.series.some((s) => s.gapCount > 0)) addNotice("lw.fftGaps");
            if (state.sourceMode === "viewport" && state.series.some((s) => s.truncated))
                addNotice("lw.fftTruncated", true);
            if (state.limited) addNotice("lw.fftLimit");
            const warningsKey = JSON.stringify(notices);
            if (warningsKey !== state.lastWarningsKey) {
                state.lastWarningsKey = warningsKey;
                warnings.replaceChildren();
                warnings.hidden = !notices.length;
                const summaryNotices = notices.map((n) => n.text).join(" ");
                warnings.title = summaryNotices;
                if (notices.length) {
                    const hasStrong = notices.some((n) => n.strong);
                    const badge = doc.createElement("button");
                    badge.type = "button";
                    badge.className = "fft-warning-badge" + (hasStrong ? " warning" : "");
                    badge.setAttribute("aria-expanded", "false");
                    badge.title = summaryNotices;
                    badge.innerHTML = hasStrong
                        ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2 14.2 13H1.8Z"/><path d="M8 6.2v3.3"/><circle cx="8" cy="11.3" r=".55" fill="currentColor" stroke="none"/></svg>'
                        : '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.8"/><path d="M8 7v3.8"/><circle cx="8" cy="5.1" r=".55" fill="currentColor" stroke="none"/></svg>';
                    const count = doc.createElement("span");
                    count.textContent = String(notices.length);
                    badge.append(count);
                    const pop = doc.createElement("div");
                    pop.className = "fft-warning-popover";
                    pop.hidden = true;
                    for (const item of notices) {
                        const row = doc.createElement("div");
                        row.className = "fft-warning-item" + (item.strong ? " warning" : "");
                        row.textContent = item.text;
                        pop.append(row);
                    }
                    const placePopover = (open) => {
                        pop.hidden = !open;
                        badge.setAttribute("aria-expanded", String(open));
                        if (!open) return;
                        const rect = zoom.rect(badge);
                        const vp = zoom.viewport(view);
                        const popW = pop.offsetWidth || 240;
                        const popH = pop.offsetHeight || 60;
                        pop.style.left = clamp(rect.right - popW, 6, Math.max(6, vp.width - popW - 6)) + "px";
                        const below = rect.bottom + 5;
                        pop.style.top =
                            below + popH <= vp.height - 6 ? below + "px" : Math.max(6, rect.top - popH - 5) + "px";
                    };
                    badge.addEventListener("pointerenter", () => placePopover(true));
                    badge.addEventListener("pointerleave", () => {
                        if (badge.dataset.pinned !== "true") placePopover(false);
                    });
                    badge.addEventListener("click", (e) => {
                        e.stopPropagation();
                        const next = badge.dataset.pinned !== "true";
                        badge.dataset.pinned = String(next);
                        placePopover(next);
                    });
                    warnings.append(badge, pop);
                }
            }

            const status = state.series.some((s) => s.status === "insufficientSamples")
                ? "lw.fftShort"
                : state.series.some((s) => s.status === "unsupportedType")
                  ? "lw.fftUnsupported"
                  : "lw.fftEmpty";
            empty.hidden = !!primary;
            empty.textContent = primary
                ? ""
                : t(state.error ? "lw.fftError" : state.inFlight ? "lw.fftLoading" : status);

            renderFocusControl(list);
            renderMarkerHud();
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
            if (!okSeries().some((s) => s.peakHoldMagnitudes)) return;
            state.decayTimer = view.setTimeout(() => {
                state.decayTimer = null;
                if (!state.open || state.peakHoldMode !== "decay") return;
                if (!accumulator.decay("decay")) return;
                state.renderCache = null;
                repaint();
                syncDecayTimer();
            }, DECAY_TICK_MS);
        }

        function recomputeLocal() {
            state.series = accumulator.update(state.rawSeries, {
                replay: true,
                sourceMode: state.sourceMode,
                peakHoldMode: state.peakHoldMode,
                averageCount: state.averageCount
            });
            describe();
            syncDecayTimer();
        }

        function layout() {
            const full = state.open && state.maximized;
            wrap.classList.toggle("fft-open", state.open);
            wrap.classList.toggle("fft-maximized", full);
            analysis.invalidateTimeChart();
            pane.hidden = !state.open;
            split.hidden = !state.open || full;
            const fftToggle = $("fftToggle");
            fftToggle.setAttribute("aria-pressed", String(state.open));
            fftToggle.classList.toggle("ghost", !state.open);
            const button = $("fftMaximize");
            button.setAttribute("aria-pressed", String(full));
            button.title = t(full ? "lw.fftRestore" : "lw.fftMax");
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
            layout();
            describe();
        }

        function resetView() {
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
            accumulator.reset();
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

        function key() {
            return JSON.stringify([
                analysis.getHistoryConfig().configKey,
                options(),
                liveRequest(),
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
                state.series = m.error
                    ? []
                    : accumulator.update(state.rawSeries, {
                          inspect: analysis.isFrozen() || !analysis.isFollowing(),
                          sourceMode: state.sourceMode,
                          peakHoldMode: state.peakHoldMode,
                          averageCount: state.averageCount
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
                    updateSummary(list);
                    renderFocusControl(list);
                    renderMarkerHud();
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
                    resetView();
                    refresh();
                }
                return;
            }
            if (!state.open) return;
            if (reason === "gain" || reason === "style") {
                renderFocusControl(okSeries());
                renderMarkerHud();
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
        $("fftClose").addEventListener("click", toggle);
        $("fftMaximize").addEventListener("click", () => {
            state.maximized = !state.maximized;
            layout();
            repaint();
            save();
        });
        $("fftReset").addEventListener("click", resetView);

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

        function placeMarkerAt(xPx, g) {
            const freqHz = freqAtX(xPx, g, true);
            const now = clock.now();
            if (!state.preClickMarkers || now - state.preClickMarkers.at >= 450) {
                state.preClickMarkers = { at: now, list: state.markers.map((m) => ({ ...m })) };
            } else {
                state.preClickMarkers.at = now;
            }
            if (state.markers.length < 2) {
                state.markers.push({ freqHz });
            } else {
                const d0 = Math.abs(state.markers[0].freqHz - freqHz);
                const d1 = Math.abs(state.markers[1].freqHz - freqHz);
                state.markers[d0 <= d1 ? 0 : 1] = { freqHz };
            }
            renderMarkerHud();
            repaint();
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
                renderMarkerHud();
            }
            resetView();
        });

        canvas.addEventListener("contextmenu", (e) => {
            if (!state.markers.length) return;
            e.preventDefault();
            state.markers = [];
            renderMarkerHud();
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
            if (e.shiftKey) {
                state.boxZoom = { id: e.pointerId, x0: p.x, y0: p.y, x1: p.x, y1: p.y, g };
                canvas.style.cursor = "zoom-in";
                repaint();
                return;
            }
            state.drag = { ...p, id: e.pointerId, g, moved: false, movedX: false, movedY: false };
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
                renderMarkerHud();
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
                if (committed && !d.moved && state.geometry) {
                    placeMarkerAt(d.x, state.geometry);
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
                renderMarkerHud();
                repaint();
                return;
            }
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            const k = e.key.toLowerCase();
            if (k === "r" || k === "0") {
                e.preventDefault();
                resetView();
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
                resetView();
                renderMarkerHud();
                save();
            }
        });

        if (view.ResizeObserver) {
            new view.ResizeObserver(() => {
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

        applyI18n();
        return { saved, onResult, applyI18n, isMaximized: () => state.open && state.maximized };
    }

    return { create };
});
