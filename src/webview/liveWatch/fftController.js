"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports)
        module.exports = factory(
            require("./fftChart"),
            require("./fftEngine"),
            require("./chartTransport"),
            require("../pageZoom")
        );
    else
        root.EmberProbeFftController = factory(
            root.EmberProbeFftChart,
            root.EmberProbeFftEngine,
            root.EmberProbeChartTransport,
            root.EmberProbePageZoom
        );
})(globalThis, function (chart, engine, transport, zoom) {
    const choices = {
        sourceMode: engine.SOURCE_MODES,
        fftSize: engine.FFT_SIZES,
        window: engine.WINDOWS,
        yMode: ["db", "linear", "rms"],
        xScale: ["linear", "log"]
    };
    const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
    function create(analysis, initial, t, save, view = globalThis, clock = Date) {
        const doc = view.document,
            $ = (id) => doc.getElementById(id);
        const canvas = $("fftCanvas"),
            wrap = $("chartWrap"),
            pane = $("fftPane"),
            split = $("fftSplitter"),
            tooltip = $("fftTooltip");
        const state = {
            open: initial?.open === true,
            maximized: initial?.maximized === true,
            heightRatio: Number.isFinite(initial?.heightRatio) ? clamp(initial.heightRatio, 0.15, 0.85) : 0.46,
            removeDc: initial?.removeDc !== false,
            autoY: true,
            viewX: null,
            viewY: null,
            pointer: null,
            geometry: null,
            series: [],
            error: false,
            limited: false,
            inFlight: null,
            pending: false,
            timer: null,
            last: -Infinity,
            seq: 0,
            drag: null,
            resize: null
        };
        const controls = {
            sourceMode: $("fftSource"),
            fftSize: $("fftSize"),
            window: $("fftWindow"),
            yMode: $("fftYMode"),
            xScale: $("fftXScale")
        };
        for (const [key, list] of Object.entries(choices)) {
            state[key] = list.includes(initial?.[key]) ? initial[key] : list[0];
            const control = controls[key];
            control.value = String(state[key]);
            control.addEventListener("change", () => {
                state[key] = list.find((v) => String(v) === control.value) ?? list[0];
                reset();
                if (key !== "yMode" && key !== "xScale") refresh();
                save();
            });
        }
        $("fftRemoveDc").checked = state.removeDc;
        $("fftRemoveDc").addEventListener("change", () => {
            state.removeDc = $("fftRemoveDc").checked;
            refresh();
            save();
        });
        function options() {
            const { sourceMode, fftSize, window, removeDc } = state;
            return { sourceMode, fftSize, window, removeDc };
        }
        function saved() {
            const { open, maximized, heightRatio, yMode, xScale } = state;
            return { open, maximized, heightRatio, yMode, xScale, ...options() };
        }
        function repaint() {
            if (!state.open) return;
            const hover = chart.paint(
                canvas,
                state.series.filter((s) => s.status === "ok"),
                analysis,
                state,
                view.devicePixelRatio * zoom.scale(doc)
            );
            tooltip.hidden = !hover;
            if (!hover) return;
            tooltip.textContent =
                "f = " +
                chart.frequency(hover.freqHz) +
                " · T = " +
                (hover.periodSec === null ? "—" : chart.scalar(hover.periodSec) + " s");
            for (const item of hover.items) {
                const row = doc.createElement("div");
                row.style.color = item.color;
                row.textContent =
                    item.displayName +
                    "  " +
                    chart.amplitude(state.yMode === "db" ? item.db : item.amplitude, state.yMode);
                tooltip.append(row);
            }
            const { x, y } = state.pointer;
            tooltip.style.left =
                Math.max(0, x + tooltip.offsetWidth + 14 > canvas.clientWidth ? x - tooltip.offsetWidth - 12 : x + 12) +
                "px";
            tooltip.style.top = Math.max(0, Math.min(y + 10, canvas.clientHeight - tooltip.offsetHeight)) + "px";
        }
        function describe() {
            const primary = state.series.find((s) => s.status === "ok"),
                warnings = $("fftWarnings"),
                empty = $("fftEmpty");
            const hz = chart.frequency;
            $("fftSummary").textContent = primary
                ? analysis.displayName(primary.name) +
                  " · f_peak " +
                  (primary.peaks.length ? hz(primary.peaks[0].freqHz) : "—") +
                  " · f_s " +
                  hz(primary.sampleRateHz) +
                  " · Δf " +
                  hz(primary.df) +
                  " · M/N " +
                  primary.sampleCount +
                  "/" +
                  primary.fftSize
                : "";
            warnings.replaceChildren();
            function pill(key, strong = false) {
                const el = doc.createElement("span");
                el.textContent = t(key);
                if (strong) el.className = "warning";
                warnings.append(el);
            }
            if (state.series.some((s) => s.highJitter || s.jitterRatio > 0.5)) pill("lw.fftJitter", true);
            else if (state.series.some((s) => s.resampled)) pill("lw.fftResampled");
            if (state.series.some((s) => s.gapCount > 0)) pill("lw.fftGaps");
            if (state.sourceMode === "viewport" && state.series.some((s) => s.truncated)) pill("lw.fftTruncated", true);
            if (state.limited) pill("lw.fftLimit");
            const status = state.series.some((s) => s.status === "insufficientSamples")
                ? "lw.fftShort"
                : state.series.some((s) => s.status === "unsupportedType")
                  ? "lw.fftUnsupported"
                  : "lw.fftEmpty";
            empty.hidden = !!primary;
            empty.textContent = primary
                ? ""
                : t(state.error ? "lw.fftError" : state.inFlight ? "lw.fftLoading" : status);
            repaint();
        }
        function layout() {
            const full = state.open && state.maximized;
            wrap.classList.toggle("fft-open", state.open);
            wrap.classList.toggle("fft-maximized", full);
            pane.hidden = !state.open;
            split.hidden = !state.open || full;
            $("fftToggle").setAttribute("aria-pressed", String(state.open));
            const button = $("fftMaximize");
            button.textContent = full ? "◫" : "□";
            button.title = t(full ? "lw.fftRestore" : "lw.fftMax");
            button.setAttribute("aria-label", button.title);
            wrap.style.setProperty("--fft-height", state.heightRatio * 100 + "%");
            split.setAttribute("aria-valuenow", String(Math.round(100 * (1 - state.heightRatio))));
        }
        function applyI18n() {
            for (const el of [split, $("fftToggle"), ...pane.querySelectorAll("[data-i18n-title]")]) {
                el.title = t(el.dataset.i18nTitle);
                el.setAttribute("aria-label", el.title);
            }
            layout();
            describe();
        }
        function reset() {
            state.autoY = true;
            state.viewY = state.viewX = state.pointer = state.drag = null;
            repaint();
        }
        function cancelRequest() {
            view.clearTimeout(state.timer);
            state.timer = state.inFlight = null;
            state.pending = false;
        }
        function cancel() {
            cancelRequest();
            state.last = -Infinity;
            clearResult();
            reset();
            describe();
        }
        function clearResult() {
            state.series = [];
            state.error = state.limited = false;
        }
        function key() {
            return JSON.stringify([analysis.getHistoryConfig().configKey, options()]);
        }
        function dispatch() {
            state.timer = null;
            if (!state.open) return;
            if (state.inFlight) {
                state.pending = true;
                return;
            }
            state.pending = false;
            const { names } = analysis.getHistoryConfig();
            const range = state.sourceMode === "latest" ? null : (analysis.getTimeRange() ?? analysis.getBounds());
            if (!names.length || (!range && state.sourceMode === "viewport")) {
                clearResult();
                describe();
                return;
            }
            const request = (state.inFlight = {
                type: "chartFft",
                requestId: ++state.seq,
                configKey: key(),
                names,
                range,
                snapshotId: analysis.getSnapshotId(),
                historyRevision: analysis.getHistoryRevision(),
                options: options()
            });
            state.last = clock.now();
            if (!state.series.length) describe();
            analysis.post(request);
        }
        function schedule(delay) {
            if (state.pending && state.inFlight) return;
            view.clearTimeout(state.timer);
            if (delay > 0) state.timer = view.setTimeout(dispatch, delay);
            else dispatch();
        }
        function refresh() {
            clearResult();
            schedule(0);
            describe();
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
            if (
                req.configKey === key() &&
                req.historyRevision === analysis.getHistoryRevision() &&
                req.snapshotId === analysis.getSnapshotId()
            ) {
                state.error = !!m.error;
                state.series = m.error ? [] : transport.decodeFft(m.series);
                state.limited = !!m.seriesLimitReached;
                describe();
            }
            if (state.pending) dispatch();
        }
        analysis.subscribe((reason) => {
            if (!state.open) return;
            if (reason === "gain" || reason === "style") {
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
                dispatch();
                return;
            }
            if (reason === "config" || reason === "visibility") {
                refresh();
                return;
            }
            if ((reason === "historyStatus" || reason === "run") && analysis.isFrozen()) return;
            if (reason === "viewport" && state.sourceMode === "latest") return;
            if (reason === "run" || (analysis.isRunning() && analysis.isFollowing() && !analysis.isFrozen()))
                schedule(Math.max(0, 300 - (clock.now() - state.last)));
            else if (reason === "viewport") schedule(120);
            else if (reason === "historyStatus" && state.timer === null)
                schedule(Math.max(0, 300 - (clock.now() - state.last)));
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
        $("fftReset").addEventListener("click", reset);
        function resize(ratio) {
            const height = wrap.clientHeight;
            const available = height - $("chartOverview").offsetHeight - split.offsetHeight;
            const minimum =
                120 + pane.querySelector(".fft-head").offsetHeight + pane.querySelector(".fft-meta").offsetHeight;
            state.heightRatio =
                height && available >= minimum + 130
                    ? clamp(ratio, minimum / height, (available - 130) / height)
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
        canvas.addEventListener(
            "wheel",
            (e) => {
                const g = state.geometry;
                if (!g || e.ctrlKey || e.metaKey) return;
                e.preventDefault();
                const p = zoom.point(e, canvas),
                    factor = e.deltaY > 0 ? 1.25 : 0.8;
                if (e.shiftKey || p.x < g.padL) {
                    state.autoY = false;
                    state.viewY = range(g.y, (1 - (p.y - g.padT) / g.ph) * (1 - factor), factor);
                } else state.viewX = range(g.x, ((p.x - g.padL) / g.pw) * (1 - factor), factor, g.domain);
                state.pointer = p;
                repaint();
            },
            { passive: false }
        );
        canvas.addEventListener("dblclick", reset);
        canvas.addEventListener("pointerdown", (e) => {
            if (e.button !== 0 || !state.geometry) return;
            canvas.setPointerCapture?.(e.pointerId);
            state.drag = { ...zoom.point(e, canvas), id: e.pointerId, g: state.geometry };
        });
        canvas.addEventListener("pointermove", (e) => {
            const p = (state.pointer = zoom.point(e, canvas)),
                d = state.drag;
            if (d && d.id === e.pointerId && (d.moved || Math.hypot(p.x - d.x, p.y - d.y) >= 3)) {
                d.moved = true;
                state.viewX = range(d.g.x, (d.x - p.x) / d.g.pw, 1, d.g.domain);
                state.autoY = false;
                state.viewY = range(d.g.y, (p.y - d.y) / d.g.ph, 1);
            }
            repaint();
        });
        for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
            canvas.addEventListener(type, () => {
                state.drag = null;
            });
        canvas.addEventListener("pointerleave", () => {
            state.pointer = null;
            repaint();
        });
        if (view.ResizeObserver) new view.ResizeObserver(repaint).observe(canvas);
        if (view.MutationObserver) {
            const observer = new view.MutationObserver(repaint);
            for (const el of [doc.body, doc.documentElement])
                observer.observe(el, { attributes: true, attributeFilter: ["class", "style"] });
        }
        applyI18n();
        return { saved, onResult, applyI18n };
    }
    return { create };
});
