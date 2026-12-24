"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports)
        module.exports = factory(require("./chartPrimitives"), require("./fftEngine"));
    else root.EmberProbeFftChart = factory(root.EmberProbeChartPrimitives, root.EmberProbeFftEngine);
})(globalThis, function (primitives, engine) {
    const scalar = (value) => String(Number(value.toPrecision(4)));
    function frequency(value) {
        if (value >= 1e6) return scalar(value / 1e6) + " MHz";
        if (value >= 1000) return scalar(value / 1000) + " kHz";
        return scalar(value) + " Hz";
    }
    function amplitude(value, mode) {
        return mode === "db" ? scalar(value) + " dB" : scalar(value);
    }
    function paint(canvas, series, analysis, state, pixelRatio) {
        const ctx = canvas.getContext("2d");
        const size = primitives.prepareCanvas(canvas, ctx, undefined, undefined, pixelRatio);
        state.geometry = null;
        if (!size || !series.length) return null;
        const { w, h, dpr } = size;
        const padL = 70,
            padT = 12,
            pw = w - padL - 12,
            ph = h - padT - 26;
        if (pw < 20 || ph < 20) return null;
        const { xScale, yMode, pointer } = state;
        const log = xScale === "log",
            db = yMode === "db";
        const project = log ? Math.log10 : (v) => v;
        const inverse = log ? (v) => 10 ** v : (v) => v;
        const domain = {
            min: log ? Math.log10(Math.min(...series.map((s) => s.df))) : 0,
            max: project(Math.max(...series.map((s) => s.nyquistHz)))
        };
        const x = state.viewX || domain;
        const xSpan = x.max - x.min || 1;
        const px = (v) => padL + (pw * (v - x.min)) / xSpan;
        const curves = series.map((s) => {
            const gain = analysis.getGain(s.name),
                last = s.magnitudes.length - 1;
            const scaled = (bin) =>
                engine.scaleAmplitude(s.magnitudes[bin], gain, yMode === "rms", bin === 0 || bin === last);
            return {
                s,
                style: analysis.styleFor(s.name),
                scaled,
                value: db ? (bin) => engine.toDb(scaled(bin)) : scaled,
                start: Math.max(log ? 1 : 0, Math.floor(inverse(x.min) / s.df)),
                end: Math.min(last, Math.ceil(inverse(x.max) / s.df))
            };
        });
        let min = Infinity,
            max = -Infinity;
        if (state.autoY) {
            for (const c of curves)
                for (let i = c.start; i <= c.end; i++) {
                    const v = c.value(i);
                    min = Math.min(min, v);
                    max = Math.max(max, v);
                }
        }
        if (min > max) {
            min = db ? engine.DB_FLOOR : 0;
            max = db ? 0 : 1;
        }
        const padding = (max - min || Math.abs(max) * 0.1 || 1) * 0.12;
        const y = state.autoY
            ? { min: Math.max(db ? engine.DB_FLOOR : 0, min - padding), max: max + padding }
            : state.viewY;
        const ySpan = y.max - y.min || 1;
        const py = (v) => padT + (ph * (y.max - v)) / ySpan;
        const g = (state.geometry = { padL, padT, pw, ph, x, y, domain });
        const theme = analysis.getThemeStyle();
        const fg = theme.getPropertyValue("--vscode-foreground") || "#aaa";
        const bg = theme.getPropertyValue("--vscode-editor-background") || "#222";
        const font = theme.fontFamily || "sans-serif";
        ctx.save();
        ctx.font = "10px " + font;
        ctx.textBaseline = "middle";
        ctx.fillStyle = ctx.strokeStyle = fg;
        ctx.lineWidth = 1 / dpr;
        const crisp = (v) => (Math.floor(v * dpr) + 0.5) / dpr;
        ctx.beginPath();
        const nx = Math.max(1, Math.floor(pw / 88)),
            ny = Math.max(1, Math.floor(ph / 36));
        for (let i = 0; i <= nx; i++) {
            const u = crisp(padL + (pw * i) / nx);
            ctx.moveTo(u, padT);
            ctx.lineTo(u, padT + ph);
            ctx.textAlign = i === nx ? "right" : i ? "center" : "left";
            ctx.fillText(frequency(inverse(x.min + (xSpan * i) / nx)), u, h - 12);
        }
        ctx.textAlign = "right";
        for (let i = 0; i <= ny; i++) {
            const v = crisp(padT + (ph * i) / ny);
            ctx.moveTo(padL, v);
            ctx.lineTo(padL + pw, v);
            ctx.fillText(amplitude(y.max - (ySpan * i) / ny, yMode), padL - 5, v, padL - 7);
        }
        ctx.globalAlpha = 0.16;
        ctx.stroke();
        ctx.restore();
        ctx.save();
        ctx.beginPath();
        ctx.rect(padL, padT, pw, ph);
        ctx.clip();
        for (const { s, style, value, start, end } of curves) {
            ctx.strokeStyle = style.color;
            ctx.lineWidth = style.width || 1;
            ctx.setLineDash(style.dash ?? (style.line === "dashed" ? [8, 4] : style.line === "dotted" ? [2, 4] : []));
            ctx.beginPath();
            for (let i = start; i <= end; i++) {
                const u = px(project(i * s.df)),
                    v = py(value(i));
                if (i === start) ctx.moveTo(u, v);
                else ctx.lineTo(u, v);
            }
            ctx.stroke();
        }
        const primary = curves[0];
        const boxes = [];
        ctx.font = "10px " + font;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        for (const peak of (primary.s.peaks || []).slice(0, 3)) {
            const v = primary.value(peak.bin),
                left = px(project(peak.freqHz)),
                top = py(v);
            if (left < padL || left > padL + pw || top < padT || top > padT + ph) continue;
            ctx.fillStyle = primary.style.color;
            ctx.fillRect(left - 2, top - 2, 4, 4);
            const text = frequency(peak.freqHz) + " / " + amplitude(v, yMode),
                width = ctx.measureText(text).width + 8;
            if (width > pw) continue;
            const a = Math.max(padL, Math.min(left + 4, padL + pw - width));
            for (const offset of [-12, 12, 30, -30]) {
                const b = top + offset;
                if (
                    b < padT + 8 ||
                    b > padT + ph - 8 ||
                    boxes.some((r) => a < r.right && a + width > r.left && Math.abs(b - r.y) < 17)
                )
                    continue;
                boxes.push({ left: a, right: a + width, y: b });
                ctx.globalAlpha = 0.86;
                ctx.fillStyle = bg;
                ctx.fillRect(a, b - 8, width, 16);
                ctx.globalAlpha = 1;
                ctx.fillStyle = fg;
                ctx.fillText(text, a + 4, b);
                break;
            }
        }
        ctx.restore();
        if (!pointer || pointer.x < padL || pointer.x > padL + pw || pointer.y < padT || pointer.y > padT + ph)
            return null;
        const freqHz = inverse(x.min + ((pointer.x - padL) / pw) * xSpan);
        const level = y.max - ((pointer.y - padT) / ph) * ySpan;
        primitives.drawCrosshairLines(ctx, pointer.x, pointer.y, g, fg);
        primitives.drawAxisBadge(ctx, frequency(freqHz), pointer.x, h - 12, 110, bg, fg, "center", w, font);
        primitives.drawAxisBadge(ctx, amplitude(level, yMode), 1, pointer.y, padL - 2, bg, fg, "left", w, font);
        const items = [];
        for (const { s, style, scaled } of curves) {
            // Allow roundoff at log-axis endpoints.
            if (freqHz > s.nyquistHz * (1 + 1e-12) || (log && freqHz < s.df * (1 - 1e-12))) continue;
            const bin = Math.max(log ? 1 : 0, Math.min(s.magnitudes.length - 1, Math.round(freqHz / s.df))),
                amp = scaled(bin);
            items.push({
                name: s.name,
                displayName: analysis.displayName(s.name),
                color: style.color,
                amplitude: amp,
                db: engine.toDb(amp),
                bin
            });
        }
        return { freqHz, periodSec: freqHz > 0 ? 1 / freqHz : null, items };
    }
    return { paint, frequency, amplitude, scalar };
});
