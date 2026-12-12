"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory(require("./spectrum"));
    else root.EmberProbeSpectrumPanel = factory(root.EmberProbeSpectrum);
})(globalThis, function (spectrum) {
    const REFRESH_MS = 250;
    const number = (v) => String(Number(v.toPrecision(5)));
    const db = (v) => Math.max(-120, 20 * Math.log10(v));

    function create({ state, chart, $, t, post, displayNameFor, colorFor, isComposite, revision }) {
        const panel = $("fftPanel"),
            canvas = $("fftCanvas"),
            source = $("fftSource");
        const view = (state.spectrum = { next: 0, pending: null, result: null, pointer: null });
        const size = () => Number($("fftSize").value);
        const end = () => (!state.frozen && chart.follow ? null : (chart.x?.max ?? null));

        function empty(message) {
            view.result = null;
            canvas.hidden = true;
            $("fftEmpty").hidden = false;
            $("fftEmpty").textContent = message;
            for (const id of ["fftRate", "fftWarning", "fftPeak", "fftCursor"]) $(id).textContent = "";
        }

        function paint() {
            if (panel.hidden || !view.result) return;
            const { bins, peak, resolution, hz, jitter } = view.result;
            const log = $("fftScale").value === "db";
            const amplitude = (value) => (log ? number(db(value)) + " dB" : number(value));
            $("fftPeak").textContent = peak
                ? t("lw.fftPeak", { hz: number(peak * resolution), value: amplitude(bins[peak]) })
                : t("lw.fftFlat");
            $("fftRate").textContent = t("lw.fftRate", {
                hz: number(hz),
                df: number(resolution),
                jitter: (100 * jitter).toFixed(1)
            });
            $("fftWarning").textContent = jitter > 0.1 ? t("lw.fftJitter") : "";
            $("fftEmpty").hidden = true;
            canvas.hidden = false;
            const w = canvas.clientWidth,
                h = canvas.clientHeight;
            if (w < 100 || h < 70) return;
            const ratio = window.devicePixelRatio || 1;
            canvas.width = Math.round(w * ratio);
            canvas.height = Math.round(h * ratio);
            const ctx = canvas.getContext("2d");
            const style = getComputedStyle(document.body);
            const color = colorFor(source.value);
            ctx.scale(ratio, ratio);
            ctx.font = "11px " + (style.fontFamily || "sans-serif");
            const min = log ? -120 : 0;
            const max = log ? Math.max(0, Math.ceil(db(bins[peak]) / 10) * 10 + 10) : bins[peak] * 1.12 || 1;
            const left = 62,
                right = w - 34,
                top = 10,
                bottom = h - 24;
            const x = (bin) => left + ((right - left) * bin) / (bins.length - 1);
            const y = (v) => bottom - ((bottom - top) * (v - min)) / (max - min);
            const columns = Math.max(1, Math.min(10, Math.floor((right - left) / 80)));
            const rows = h > 185 ? 4 : 2;
            ctx.fillStyle = style.color;
            ctx.strokeStyle = style.color;
            ctx.textBaseline = "middle";
            ctx.textAlign = "right";
            ctx.beginPath();
            for (let i = 0; i <= rows; i++) {
                const v = min + ((max - min) * i) / rows;
                ctx.fillText(String(Number(v.toPrecision(3))), left - 8, y(v), left - 12);
                ctx.moveTo(left, y(v));
                ctx.lineTo(right, y(v));
            }
            ctx.textAlign = "center";
            for (let i = 0; i <= columns; i++) {
                const pos = x(((bins.length - 1) * i) / columns);
                ctx.fillText(number((hz * i) / (2 * columns)) + (i === columns ? " Hz" : ""), pos, bottom + 14, 66);
                ctx.moveTo(pos, top);
                ctx.lineTo(pos, bottom);
            }
            ctx.globalAlpha = 0.16;
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(left, bottom);
            for (let i = 1; i < bins.length; i++) ctx.lineTo(x(i), y(log ? db(bins[i]) : bins[i]));
            ctx.strokeStyle = ctx.fillStyle = color;
            ctx.globalAlpha = 1;
            ctx.lineWidth = 1.5;
            ctx.stroke();
            ctx.lineTo(right, bottom);
            ctx.closePath();
            ctx.globalAlpha = 0.12;
            ctx.fill();
            ctx.globalAlpha = 1;
            const pointer = view.pointer;
            const hover = pointer != null && pointer >= left && pointer <= right;
            const k = hover ? Math.round(((pointer - left) / (right - left)) * (bins.length - 1)) : peak;
            $("fftCursor").textContent = hover ? number(k * resolution) + " Hz · " + amplitude(bins[k]) : "";
            if (hover) {
                ctx.beginPath();
                ctx.setLineDash([3, 3]);
                ctx.moveTo(x(k), top);
                ctx.lineTo(x(k), bottom);
                ctx.stroke();
            }
            if (k) {
                const marker = y(log ? db(bins[k]) : bins[k]);
                ctx.beginPath();
                ctx.arc(x(k), marker, 3.5, 0, Math.PI * 2);
                ctx.fill();
                const direction = x(k) < (left + right) / 2 ? 1 : -1;
                ctx.textAlign = direction === 1 ? "left" : "right";
                ctx.fillStyle = style.color;
                ctx.fillText(number(k * resolution) + " Hz", x(k) + direction * 9, Math.min(marker, bottom - 10));
            }
        }

        function tick(now) {
            if (panel.hidden || now < view.next) return;
            view.next = now + REFRESH_MS;
            const items = state.watch.filter((item) => !isComposite(item) && !state.hidden[item.name]);
            const list = JSON.stringify(items.map((item) => [item.name, item.displayName]));
            if (list !== view.list) {
                const previous = source.value;
                source.replaceChildren(...items.map((item) => new Option(displayNameFor(item), item.name)));
                if (items.some((item) => item.name === previous)) source.value = previous;
                source.disabled = !items.length;
                view.list = list;
            }
            const item = items[source.selectedIndex];
            const history = state.remoteHistory;
            const status = state.frozen ? history.status : history.liveStatus;
            const key = JSON.stringify([
                revision(),
                history.snapshotId,
                item?.name,
                item?.type,
                item?.address,
                item?.bitOffset,
                item?.bitSize,
                size(),
                end()
            ]);
            if (view.key !== key || (!status?.bounds && view.last != null)) {
                view.key = key;
                view.pending = view.last = null;
                empty(t(item ? "lw.waitSamples" : "lw.fftChoose"));
            }
            if (!item || !status?.bounds || history.operation != null) return;
            if (view.pending && now - view.pending.at < 3000) return;
            if (view.last === status.revision) return;
            const requestId = ++history.nextId;
            view.pending = { requestId, revision: status.revision, at: now, name: item.name, endMs: end() };
            post({
                type: "chartSpectrum",
                requestId,
                name: item.name,
                size: size(),
                endMs: end(),
                historyRevision: revision(),
                snapshotId: history.snapshotId
            });
        }

        function receive(message) {
            const request = view.pending;
            if (!request || request.requestId !== message.requestId) return;
            view.pending = null;
            if (
                panel.hidden ||
                request.name !== source.value ||
                message.historyRevision !== revision() ||
                (message.snapshotId ?? null) !== state.remoteHistory.snapshotId ||
                request.endMs !== end()
            )
                return;
            view.last = request.revision;
            if (message.error) return empty(t("lw.fftUnavailable"));
            if (message.gap) return empty(t("lw.fftGap"));
            if (!message.data) return empty(t("lw.fftWaiting", { count: message.available, size: size() }));
            const result = spectrum.analyze(message.data, $("fftWindow").value === "hann");
            if (result.issue === "timing") return empty(t("lw.fftTiming"));
            if (result.issue) return empty(t(result.issue === "gap" ? "lw.fftGap" : "lw.fftUnavailable"));
            view.result = result;
            paint();
        }

        function reset() {
            view.key = view.pending = null;
            view.next = 0;
            view.pointer = null;
            empty("");
        }
        $("fft").onclick = () => {
            panel.hidden = !panel.hidden;
            $("fft").setAttribute("aria-expanded", String(!panel.hidden));
            reset();
            if (!panel.hidden) panel.scrollIntoView?.({ block: "nearest" });
            state.dirty = true;
        };
        source.onchange = $("fftSize").onchange = $("fftWindow").onchange = reset;
        $("fftScale").onchange = paint;
        canvas.onpointermove = (event) => {
            view.pointer = event.offsetX;
            paint();
        };
        canvas.onpointerleave = () => {
            view.pointer = null;
            paint();
        };
        if (window.ResizeObserver) new ResizeObserver(paint).observe(canvas);
        return { tick, receive, reset };
    }
    return { create };
});
