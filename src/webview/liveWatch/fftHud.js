"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports)
        module.exports = factory(require("./fftChart"), require("./fftAnalysis"), require("../pageZoom"));
    else root.EmberProbeFftHud = factory(root.EmberProbeFftChart, root.EmberProbeFftAnalysis, root.EmberProbePageZoom);
})(globalThis, function (chart, fftAnalysis, zoom) {
    const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

    function create(env) {
        const {
            doc,
            view,
            analysis,
            state,
            t,
            elements,
            evaluateMarker,
            focusedSeries,
            activeSeries,
            setFocusOpen,
            onSelectFocus,
            onClearMarkers,
            onCopyReport,
            onDisableHold,
            onClearHoldEnvelope,
            onDisableAverage,
            onResetSource
        } = env;
        const { tooltip, markerHud, focusBtn, focusPopup, summary, warnings, empty, activeChips } = elements;
        let copyTimer = null;

        function shortLabels(list) {
            const displays = list.map((s) => analysis.displayName(s.name));
            const uniqueShort = view.EmberProbeRuntime?.uniqueShortVariableNames;
            if (typeof uniqueShort === "function") return uniqueShort(displays);
            return displays.map((display) => {
                const idx = Math.max(display.lastIndexOf("."), display.lastIndexOf("::"));
                return idx >= 0 ? display.slice(idx) : display;
            });
        }

        function channelSuffix(items) {
            if (!items.length) return "";
            const labels = shortLabels(items);
            const shown = labels.slice(0, 3).join(", ");
            return labels.length > 3 ? shown + " +" + (labels.length - 3) : shown;
        }

        function flashCopied() {
            const copyBtn = state.markerHudParts?.copyBtn;
            if (!copyBtn) return;
            const copiedLabel = t("lw.fftCopied");
            copyBtn.textContent = "✓";
            copyBtn.dataset.copied = "true";
            copyBtn.title = copiedLabel;
            copyBtn.setAttribute("aria-label", copiedLabel);
            if (copyTimer !== null) view.clearTimeout(copyTimer);
            copyTimer = view.setTimeout(() => {
                copyTimer = null;
                if (!state.markerHudParts?.copyBtn) return;
                const copyLabel = t("lw.fftCopyReport");
                copyBtn.textContent = "⧉";
                delete copyBtn.dataset.copied;
                copyBtn.title = copyLabel;
                copyBtn.setAttribute("aria-label", copyLabel);
            }, 1200);
        }

        function dispose() {
            if (copyTimer !== null) {
                view.clearTimeout(copyTimer);
                copyTimer = null;
            }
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
                const copyBtn = doc.createElement("button");
                copyBtn.type = "button";
                copyBtn.className = "fft-marker-copy";
                copyBtn.textContent = "⧉";
                copyBtn.addEventListener("click", () => onCopyReport());
                const clearBtn = doc.createElement("button");
                clearBtn.type = "button";
                clearBtn.className = "fft-marker-clear";
                clearBtn.textContent = "×";
                clearBtn.addEventListener("click", () => onClearMarkers());
                markerHud.append(itemsWrap, copyBtn, clearBtn);
                state.markerHudParts = { itemsWrap, copyBtn, clearBtn };
            }
            const { itemsWrap, copyBtn, clearBtn } = state.markerHudParts;
            const clearLabel = t("lw.fftClearMarkers");
            if (clearBtn.title !== clearLabel) {
                clearBtn.title = clearLabel;
                clearBtn.setAttribute("aria-label", clearLabel);
            }
            if (copyBtn.dataset.copied !== "true") {
                const copyLabel = t("lw.fftCopyReport");
                if (copyBtn.title !== copyLabel) {
                    copyBtn.title = copyLabel;
                    copyBtn.setAttribute("aria-label", copyLabel);
                }
            }
            const evaluated = state.markers.map((m) => evaluateMarker(m, focused)).filter(Boolean);
            const logY = fftAnalysis.isLogYMode(state.yMode);
            const fmtVal = (ev) => (ev.bin === null ? "—" : chart.amplitude(logY ? ev.db : ev.amplitude, state.yMode));
            const partsList = evaluated.map((ev, idx) => ["M" + (idx + 1), chart.frequency(ev.freqHz), fmtVal(ev)]);
            let deltaText = "";
            if (evaluated.length === 2) {
                const delta = fftAnalysis.computeMarkerDelta(evaluated[0], evaluated[1]);
                const parts = ["Δf " + (delta.df > 0 ? "+" : "") + chart.frequency(delta.df)];
                if (delta.periodSec !== null) parts.push("(" + chart.period(delta.periodSec) + ")");
                if (delta.ratio !== null && delta.ratio > 0) parts.push(fftAnalysis.scalar(delta.ratio) + "×");
                if (logY && delta.dDb !== null) parts.push("Δ " + fftAnalysis.formatDeltaDb(delta.dDb));
                else if (delta.dAmp !== null)
                    parts.push("Δ " + (delta.dAmp > 0 ? "+" : "") + fftAnalysis.scalar(delta.dAmp));
                deltaText = parts.join(" · ");
            }
            const hudKey = JSON.stringify([partsList, deltaText]);
            if (hudKey === state.lastMarkerHudKey) return;
            state.lastMarkerHudKey = hudKey;
            itemsWrap.replaceChildren();
            for (const [tagText, freqText, valueText] of partsList) {
                const seg = doc.createElement("span");
                const tag = doc.createElement("span");
                tag.className = "fft-marker-tag";
                tag.textContent = tagText;
                seg.className = "fft-marker-reading";
                const value = doc.createElement("span");
                value.className = "fft-marker-value";
                value.textContent = value.title = valueText;
                seg.append(tag, " " + freqText + " · ", value);
                itemsWrap.append(seg);
            }
            if (deltaText) {
                const dEl = doc.createElement("span");
                dEl.className = "fft-marker-delta";
                dEl.textContent = deltaText;
                itemsWrap.append(dEl);
            }
        }

        function renderActiveChips() {
            if (!activeChips) return;
            const chips = [];
            if (state.open) {
                if (state.peakHoldMode !== "off") {
                    const label = t(state.peakHoldMode === "decay" ? "lw.fftHoldDecay" : "lw.fftHoldKeep");
                    chips.push({
                        kind: "hold",
                        text: label,
                        title: t("lw.fftChipHoldTitle")
                    });
                }
                if (state.averageCount > 1) {
                    const segments = activeSeries()?.welchSegments;
                    chips.push({
                        kind: "avg",
                        text: segments > 1 ? "Welch " + segments + "×" : t("lw.fftChipAvg", { n: state.averageCount }),
                        title: t("lw.fftChipAvgTitle")
                    });
                }
                if (state.sourceMode === "latest") {
                    chips.push({
                        kind: "source",
                        text: t("lw.fftLatest"),
                        title: t("lw.fftChipLatestTitle")
                    });
                }
            }
            const chipsKey = JSON.stringify(chips);
            if (chipsKey === state.lastChipsKey) return;
            state.lastChipsKey = chipsKey;
            activeChips.replaceChildren();
            activeChips.hidden = !chips.length;
            for (const chip of chips) {
                const btn = doc.createElement("button");
                btn.type = "button";
                btn.className = "fft-mode-chip";
                btn.dataset.chip = chip.kind;
                btn.title = chip.title;
                btn.setAttribute("aria-label", chip.text + " — " + chip.title);
                const textEl = doc.createElement("span");
                textEl.textContent = chip.text;
                const xEl = doc.createElement("span");
                xEl.className = "fft-mode-chip-x";
                xEl.setAttribute("aria-hidden", "true");
                xEl.textContent = "×";
                btn.append(textEl, xEl);
                if (chip.kind === "hold") {
                    btn.addEventListener("click", (e) => {
                        if (e.shiftKey) onClearHoldEnvelope();
                        else onDisableHold();
                    });
                    btn.addEventListener("contextmenu", (e) => {
                        e.preventDefault();
                        onClearHoldEnvelope();
                    });
                } else if (chip.kind === "avg") {
                    btn.addEventListener("click", () => onDisableAverage());
                } else if (chip.kind === "source") {
                    btn.addEventListener("click", () => onResetSource());
                }
                activeChips.append(btn);
            }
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
                        onSelectFocus(name);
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

        function ensureTooltipPool() {
            if (state.tooltipPool) return state.tooltipPool;
            tooltip.replaceChildren();
            const head = doc.createElement("div");
            head.className = "fft-tooltip-head";
            const headText = doc.createTextNode("");
            const snapBadge = doc.createElement("span");
            snapBadge.className = "fft-tooltip-snap";
            snapBadge.hidden = true;
            head.append(headText, snapBadge);
            tooltip.append(head);
            state.tooltipPool = { head, headText, snapBadge, rows: [] };
            return state.tooltipPool;
        }

        function renderTooltip(hover, canvasW, canvasH) {
            if (!tooltip) return;
            const wasHidden = tooltip.hidden;
            tooltip.hidden = !hover;
            if (!hover) {
                state.lastTooltipKey = "";
                return;
            }
            const headStr = "f = " + chart.frequency(hover.freqHz) + " · T = " + chart.period(hover.periodSec);
            const snappedText = hover.snapped ? t("lw.fftSnapped") : "";
            const holdLabel = t("lw.fftHoldLabel");
            const logY = fftAnalysis.isLogYMode(state.yMode);
            const rows = hover.items.map((item) => {
                const valText = chart.amplitude(logY ? item.db : item.amplitude, state.yMode);
                const subText =
                    item.holdAmplitude !== null && state.peakHoldMode !== "off"
                        ? holdLabel + " " + chart.amplitude(logY ? item.holdDb : item.holdAmplitude, state.yMode)
                        : state.yMode === "db"
                          ? chart.amplitude(item.amplitude, "linear")
                          : logY
                            ? chart.amplitude(item.rawDb ?? item.db, "db")
                            : chart.amplitude(item.db, "db");
                return [item.color, item.displayName, valText, subText];
            });
            const tipKey = JSON.stringify([headStr, snappedText, rows]);
            if (wasHidden || tipKey !== state.lastTooltipKey) {
                state.lastTooltipKey = tipKey;
                const pool = ensureTooltipPool();
                if (pool.headText.nodeValue !== headStr) pool.headText.nodeValue = headStr;
                pool.snapBadge.hidden = !snappedText;
                if (snappedText && pool.snapBadge.textContent !== snappedText) pool.snapBadge.textContent = snappedText;
                while (pool.rows.length < rows.length) {
                    const row = doc.createElement("div");
                    row.className = "fft-tooltip-row";
                    const nameEl = doc.createElement("span");
                    nameEl.className = "fft-tooltip-name";
                    const valEl = doc.createElement("span");
                    valEl.className = "fft-tooltip-val";
                    const subEl = doc.createElement("span");
                    subEl.className = "fft-tooltip-sub";
                    row.append(nameEl, valEl, subEl);
                    tooltip.append(row);
                    pool.rows.push({ row, nameEl, valEl, subEl });
                }
                for (let i = 0; i < pool.rows.length; i++) {
                    const slot = pool.rows[i];
                    if (i < rows.length) {
                        const [color, displayName, valText, subText] = rows[i];
                        slot.row.hidden = false;
                        if (slot.row.style.borderLeftColor !== color) slot.row.style.borderLeftColor = color;
                        if (slot.nameEl.textContent !== displayName) slot.nameEl.textContent = displayName;
                        if (slot.valEl.textContent !== valText) slot.valEl.textContent = valText;
                        if (slot.subEl.textContent !== subText) slot.subEl.textContent = subText;
                    } else {
                        slot.row.hidden = true;
                    }
                }
                state.tooltipWidth = tooltip.offsetWidth;
                state.tooltipHeight = tooltip.offsetHeight;
            }
            const { x, y } = state.pointer;
            const anchorX = Number.isFinite(hover.crossX) ? hover.crossX : x;
            const tipW = state.tooltipWidth || tooltip.offsetWidth;
            const tipH = state.tooltipHeight || tooltip.offsetHeight;
            tooltip.style.left = Math.max(4, anchorX + tipW + 16 > canvasW ? anchorX - tipW - 12 : anchorX + 12) + "px";
            tooltip.style.top = Math.max(4, Math.min(y + 10, canvasH - tipH - 4)) + "px";
        }

        function updateSummary(list) {
            const primary = activeSeries(list);
            const hz = chart.frequency;

            if (primary) {
                const peakText = primary.peaks?.length ? hz(primary.peaks[0].freqHz) : "—";
                const dfText = hz(primary.df);
                const fsText = hz(primary.sampleRateHz);
                const mnText = primary.sampleCount + "/" + primary.fftSize;
                const titleParts = [
                    analysis.displayName(primary.name),
                    "P1 " + peakText,
                    "f_s " + fsText,
                    "Δf " + dfText
                ];
                if (primary.welchSegments > 1) {
                    titleParts.push("Welch " + primary.welchSegments + "×");
                } else if (primary.sampleCount < primary.fftSize && primary.sampleCount > 0) {
                    titleParts.push("RBW " + hz(primary.sampleRateHz / primary.sampleCount));
                }
                const enbw = fftAnalysis.windowEnbw(primary.window);
                if (enbw !== null) titleParts.push("ENBW " + enbw.toFixed(2) + " bins");
                titleParts.push(mnText, chart.period(primary.sampleCount / primary.sampleRateHz));
                const titleText = titleParts.join(" · ");
                if (titleText !== state.lastSummaryKey) {
                    state.lastSummaryKey = titleText;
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

        function formatNoticeDetail(items, includeJitter = false) {
            const parts = [];
            if (includeJitter) {
                let maxRatio = 0;
                for (const s of items) {
                    if (Number.isFinite(s.jitterRatio) && s.jitterRatio > maxRatio) maxRatio = s.jitterRatio;
                }
                if (maxRatio > 0) parts.push(t("lw.fftJitterRatio", { pct: (maxRatio * 100).toFixed(1) }));
            }
            if (state.series.length > 1) {
                const names = channelSuffix(items);
                if (names) parts.push(names);
            }
            return parts.length ? " (" + parts.join(" · ") + ")" : "";
        }

        function renderWarnings() {
            const notices = [];
            const highJitter = state.series.filter((s) => s.highJitter || s.jitterRatio > 0.5);
            const resampled = state.series.filter((s) => s.resampled);
            const gapped = state.series.filter((s) => s.gapCount > 0);
            const truncated = state.sourceMode === "viewport" ? state.series.filter((s) => s.truncated) : [];
            if (highJitter.length) {
                notices.push({ text: t("lw.fftJitter") + formatNoticeDetail(highJitter, true), strong: true });
            } else if (resampled.length) {
                notices.push({ text: t("lw.fftResampled") + formatNoticeDetail(resampled, true), strong: false });
            }
            if (gapped.length) notices.push({ text: t("lw.fftGaps") + formatNoticeDetail(gapped), strong: false });
            if (truncated.length)
                notices.push({ text: t("lw.fftTruncated") + formatNoticeDetail(truncated), strong: true });
            if (state.limited) notices.push({ text: t("lw.fftLimit"), strong: false });
            const warningsKey = JSON.stringify(notices);
            if (warningsKey === state.lastWarningsKey) return;
            state.lastWarningsKey = warningsKey;
            warnings.replaceChildren();
            warnings.hidden = !notices.length;
            const summaryNotices = notices.map((n) => n.text).join(" ");
            warnings.title = summaryNotices;
            if (!notices.length) return;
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
                pop.style.top = below + popH <= vp.height - 6 ? below + "px" : Math.max(6, rect.top - popH - 5) + "px";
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

        function renderEmpty(primary) {
            const status = state.series.some((s) => s.status === "insufficientSamples")
                ? "lw.fftShort"
                : state.series.some((s) => s.status === "unsupportedType")
                  ? "lw.fftUnsupported"
                  : "lw.fftEmpty";
            empty.hidden = !!primary;
            empty.textContent = primary
                ? ""
                : t(state.error ? "lw.fftError" : state.inFlight ? "lw.fftLoading" : status);
        }

        return {
            renderMarkerHud,
            renderActiveChips,
            renderFocusControl,
            renderTooltip,
            updateSummary,
            renderWarnings,
            renderEmpty,
            flashCopied,
            dispose
        };
    }

    return { create };
});
