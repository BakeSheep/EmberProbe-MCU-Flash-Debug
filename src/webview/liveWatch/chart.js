"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports)
        module.exports = factory(
            require("./chartInspection"),
            require("./backgroundIcon"),
            require("./chartPrimitives")
        );
    else
        root.EmberProbeChart = factory(
            root.EmberProbeChartInspection,
            root.EmberProbeBackgroundIcon,
            root.EmberProbeChartPrimitives
        );
})(globalThis, function (defaultInspection, BackgroundIcon, primitives) {
    function exactInteger(point) {
        if (point.valueText != null && /^-?\d+$/.test(point.valueText)) return BigInt(point.valueText);
        return Number.isSafeInteger(point.v) ? BigInt(point.v) : null;
    }

    // Subtract in integer space before converting to canvas coordinates. Raw history stays exact for CSV.
    function offsetSeries(series, norm) {
        function originFor(items) {
            for (const item of items) {
                const arr = item.arr;
                for (let j = arr.length - 1; j >= 0; j--) {
                    const p = arr[j];
                    if (Number.isSafeInteger(p.v)) continue;
                    const exact = exactInteger(p);
                    if (exact !== null && !Number.isSafeInteger(Number(exact))) return exact;
                }
            }
            return null;
        }
        const origin = norm ? null : originFor(series);
        if (origin === null && !norm) return { origin, series };
        const bases = new Map();
        if (norm)
            for (const s of series) {
                if (!bases.has(s.item.name))
                    bases.set(s.item.name, originFor(series.filter((item) => item.item.name === s.item.name)));
            }
        return {
            origin,
            series: series.map((s) => {
                const base = norm ? bases.get(s.item.name) : origin;
                if (base === null) return s;
                return {
                    ...s,
                    arr: s.arr.map((p) => {
                        if (p.v === null) return p;
                        const exact = exactInteger(p);
                        return { ...p, v: exact === null ? p.v - Number(base) : Number(exact - base) };
                    })
                };
            })
        };
    }

    function paintChart({
        canvas,
        ctx,
        chartState,
        norm,
        jitterBands,
        backgroundIcon,
        series,
        visibleNames,
        hasBounds,
        pixelRatio,
        style,
        elements,
        VP,
        padRange,
        fmtNum,
        colorFor,
        styleFor,
        inspection,
        formatChartTime,
        t,
        now = 0,
        smoothY = false,
        analysisRange = null,
        width,
        height
    }) {
        const $ = (id) => elements[id];
        const sourceSeries = series;
        // Selection changes invalidate the fit independently of history commits and curve segments.
        const visibleKey = visibleNames && JSON.stringify(visibleNames.slice().sort());
        if (visibleKey != null && chartState.visibleKey !== visibleKey) {
            chartState.visibleKey = visibleKey;
            chartState.rangeStats = chartState.fitHold = null;
            if (!norm && chartState.autoY) chartState.fitRequested = true;
        }
        const heldX = chartState.heldFitX;
        if (chartState.fitRequested || (heldX && (heldX.min !== chartState.x?.min || heldX.max !== chartState.x?.max)))
            chartState.heldFitX = null;
        smoothY = smoothY && chartState.autoY && !chartState.heldFitX;
        if (!smoothY) chartState.yFitMotion = null;
        inspection = inspection || defaultInspection;
        const screenY = inspection.screenY;
        if (!chartState.prepared || chartState.prepared.source !== series || chartState.prepared.key !== norm) {
            const value = offsetSeries(series, norm);
            // The host history uses immutable, replaced arrays. Reuse summaries across overview/detail
            // composition changes, but never cache arrays from callers without that contract.
            const summaries = (chartState.rangeCache ||= new WeakMap());
            const ranges = value.series.map(({ arr, immutableRange }) => {
                if (!immutableRange) return VP.summarizeRanges(arr);
                if (!summaries.has(arr)) summaries.set(arr, VP.summarizeRanges(arr));
                return summaries.get(arr);
            });
            chartState.prepared = { source: series, key: norm, value, ranges };
        }
        const prepared = chartState.prepared.value;
        if (
            !norm &&
            chartState.axisOrigin !== undefined &&
            chartState.axisOrigin !== prepared.origin &&
            chartState.y &&
            (!chartState.autoY || chartState.heldFitX || smoothY)
        ) {
            const shift = Number((chartState.axisOrigin ?? 0n) - (prepared.origin ?? 0n));
            chartState.y = { min: chartState.y.min + shift, max: chartState.y.max + shift };
            const fitted = chartState.yFitMotion?.target;
            if (fitted) chartState.yFitMotion.target = { min: fitted.min + shift, max: fitted.max + shift };
        }
        chartState.axisOrigin = prepared.origin;
        series = prepared.series;
        function axisText(value) {
            if (prepared.origin === null) return fmtNum(value);
            const whole = Math.floor(value);
            const scale = 100000n;
            const units =
                (prepared.origin + BigInt(whole)) * scale + BigInt(Math.round((value - whole) * Number(scale)));
            const absolute = units < 0n ? -units : units;
            const fraction = String(absolute % scale)
                .padStart(5, "0")
                .replace(/0+$/, "");
            return (units < 0n ? "-" : "") + String(absolute / scale) + (fraction ? "." + fraction : "");
        }
        function drawAxisBadge(text, x, y, maxWidth, fill, stroke, align) {
            primitives.drawAxisBadge(
                ctx,
                text,
                x,
                y,
                maxWidth,
                fill,
                stroke,
                align,
                chartState.geometry?.w ?? canvas.clientWidth,
                style.fontFamily
            );
        }
        function drawCrosshair(colors) {
            var p = chartState.pointer,
                g = chartState.geometry;
            if (!p || !g || p.x < g.padL || p.x > g.padL + g.pw || p.y < g.padT || p.y > g.padT + g.ph) return;
            var time = chartState.x.min + ((p.x - g.padL) / g.pw) * VP.span(chartState.x),
                ratio = (p.y - g.padT) / g.ph,
                yValue = chartState.y.max - ratio * VP.span(chartState.y),
                yText = axisText(yValue);
            primitives.drawCrosshairLines(ctx, p.x, p.y, g, colors.focus);
            drawAxisBadge(
                formatChartTime(time),
                p.x,
                g.padT + g.ph + 28,
                92,
                colors.background,
                colors.focus,
                "center"
            );
            if (!norm) drawAxisBadge(yText, 2, p.y, g.padL - 8, colors.background, colors.focus, "left");
        }
        function paint() {
            const size = primitives.prepareCanvas(canvas, ctx, width, height, pixelRatio);
            if (!size) return;
            const { dpr, w, h } = size;
            ctx.font = "10px " + (style.fontFamily || "sans-serif");
            const iconPadL =
                prepared.origin === null
                    ? 64
                    : Math.max(64, ctx.measureText(String(prepared.origin) + ".00000").width + 20);
            if (backgroundIcon && w > iconPadL + 18 && h > 60)
                BackgroundIcon.paint(ctx, backgroundIcon, {
                    padL: iconPadL,
                    padT: 18,
                    pw: w - iconPadL - 18,
                    ph: h - 60
                });
            var empty = $("chartEmpty");
            if (!hasBounds || !series.length) {
                chartState.hits = [];
                chartState.rangeStats = null;
                chartState.geometry = null;
                chartState.yFitMotion = null;
                empty.classList.remove("hidden");
                $("points").textContent = t("lw.points", { n: 0 });
                $("range").textContent = "-";
                return;
            }
            ctx.font = "10px " + (style.fontFamily || "sans-serif");
            var padL =
                    prepared.origin === null
                        ? 64
                        : Math.max(64, ctx.measureText(String(prepared.origin) + ".00000").width + 20),
                padR = 18,
                padT = 18,
                padB = 42,
                pw = Math.max(10, w - padL - padR),
                ph = Math.max(10, h - padT - padB),
                total = 0,
                vMin = Infinity,
                vMax = -Infinity;
            chartState.geometry = { padL: padL, padR: padR, padT: padT, padB: padB, pw: pw, ph: ph, w: w, h: h };
            const statsKey = chartState.smoothFollowing
                ? chartState.smoothCommit
                : JSON.stringify([norm, chartState.x]);
            const held = chartState.rangeStats;
            if (
                !held ||
                !Number.isFinite(held.vMin) ||
                held.key !== statsKey ||
                held.norm !== norm ||
                held.origin !== prepared.origin ||
                (!chartState.smoothFollowing && held.source !== sourceSeries)
            ) {
                const ranges = new Map();
                series.forEach(function (s, index) {
                    const {
                        min: lo,
                        max: hi,
                        count
                    } = VP.visibleRange(s.arr, chartState.x, chartState.prepared.ranges[index]);
                    vMin = Math.min(vMin, lo);
                    vMax = Math.max(vMax, hi);
                    total += count;
                    const previous = ranges.get(s.item.name) || { min: Infinity, max: -Infinity };
                    ranges.set(s.item.name, { min: Math.min(previous.min, lo), max: Math.max(previous.max, hi) });
                });
                chartState.rangeStats = {
                    key: statsKey,
                    source: sourceSeries,
                    norm,
                    origin: prepared.origin,
                    total,
                    vMin,
                    vMax,
                    ranges
                };
            } else {
                ({ total, vMin, vMax } = held);
            }
            series.forEach((s) => {
                const range = chartState.rangeStats.ranges.get(s.item.name) || { min: Infinity, max: -Infinity };
                const base = padRange(range.min, range.max);
                s.vMin = base.min;
                s.vMax = base.max;
            });
            if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
                chartState.hits = [];
                chartState.yFitMotion = null;
                empty.classList.remove("hidden");
                $("points").textContent = t("lw.points", { n: 0 });
                $("range").textContent = "-";
                return;
            }
            empty.classList.add("hidden");
            if ((chartState.autoY && !chartState.heldFitX) || chartState.fitRequested || !VP.validRange(chartState.y)) {
                const range = norm ? { min: 0, max: 1 } : { min: vMin, max: vMax };
                const padded = norm ? { min: -0.08, max: 1.08 } : padRange(vMin, vMax);
                const target = VP.fitY(range, chartState.fitMode, padded);
                chartState.y = smoothY
                    ? VP.followY(chartState, target, range, now)
                    : VP.stabilizeY(chartState, target, now);
                chartState.fitRequested = false;
            }
            var bs = style,
                fontFam = bs.fontFamily,
                descColor = bs.getPropertyValue("--vscode-descriptionForeground") || "#999",
                background = bs.getPropertyValue("--vscode-editor-background") || "#1e1e1e",
                focus = bs.getPropertyValue("--vscode-focusBorder") || "#007fd4";
            // Project at the fitted scale so easing the displayed axis does not rebuild the curve or its bands.
            let geometry = chartState.curveGeometry;
            const fit = chartState.yFitMotion?.target ?? chartState.y,
                xSpan = VP.span(chartState.x),
                fitSpan = VP.span(fit),
                // Recentring the same fit can change the span by a few floating-point bits.
                ySpan =
                    smoothY && geometry && Math.abs(fitSpan - geometry.ySpan) <= fitSpan * 1e-12
                        ? geometry.ySpan
                        : fitSpan,
                pxPerMs = pw / xSpan,
                pxPerValue = ph / VP.span(chartState.y),
                referencePxPerValue = ph / ySpan;
            const geometryKey = JSON.stringify([
                norm,
                !!jitterBands,
                xSpan,
                ySpan,
                w,
                h,
                dpr,
                padL,
                padR,
                padT,
                padB,
                norm ? series.map((s) => [s.vMin, s.vMax]) : null
            ]);
            if (
                !geometry ||
                geometry.source !== sourceSeries ||
                geometry.key !== geometryKey ||
                chartState.x.min < geometry.min ||
                chartState.x.max > geometry.max
            ) {
                // Jitter columns share the reductions' absolute power-of-two time bins, so spikes do not flip
                // between the band and the line whenever the view scrolls or "All" grows.
                const binMs = inspection.columnBin(xSpan, pw),
                    xRef = Math.floor(chartState.x.min / binMs) * binMs,
                    yRef = fit.max,
                    min = chartState.smoothFollowing ? xRef : xRef - xSpan / 2,
                    max = chartState.x.max + (chartState.smoothFollowing ? Math.min(xSpan / 2, 5000) : xSpan / 2);
                geometry = chartState.curveGeometry = {
                    source: sourceSeries,
                    key: geometryKey,
                    min,
                    max,
                    xRef,
                    yRef,
                    ySpan,
                    value: series.map((s, index) => {
                        const from = Math.max(0, inspection.lowerBound(s.arr, min) - 1),
                            to = Math.min(s.arr.length, inspection.lowerBound(s.arr, max) + 1),
                            length = to - from,
                            xs = new Float64Array(length),
                            ys = new Float64Array(length),
                            columns = jitterBands ? new Float64Array(length) : null,
                            raw = sourceSeries[index].arr.slice(from, to);
                        for (let i = 0; i < length; i++) {
                            const p = s.arr[from + i],
                                value = norm ? (p.v - s.vMin) / (s.vMax - s.vMin || 1) : p.v;
                            xs[i] = (p.t - xRef) * pxPerMs;
                            ys[i] = (yRef - value) * referencePxPerValue;
                            if (columns) columns[i] = Math.floor((p.t - xRef) / binMs);
                        }
                        return {
                            name: s.item.name,
                            xs,
                            ys,
                            raw,
                            ...(jitterBands
                                ? {
                                      banded: inspection.jitterBands(xs, ys, raw, undefined, undefined, {
                                          columns,
                                          width: binMs * pxPerMs
                                      })
                                  }
                                : { drawing: inspection.envelopeIndices(xs, ys, raw) })
                        };
                    })
                };
            }
            for (const curve of geometry.value) {
                curve.dx = padL + (geometry.xRef - chartState.x.min) * pxPerMs;
                curve.dy = padT + (chartState.y.max - geometry.yRef) * pxPerValue;
                curve.yScale = pxPerValue / referencePxPerValue;
            }
            const pointer = chartState.pointer;
            const inPlot =
                pointer && pointer.x >= padL && pointer.x <= padL + pw && pointer.y >= padT && pointer.y <= padT + ph;
            chartState.hits = inspection && inPlot ? inspection.hit(chartState.curveGeometry.value, pointer) : [];
            const selected = chartState.selectedName || chartState.hits[0]?.name;
            ctx.lineWidth = 1;
            ctx.font = "10px " + fontFam;
            ctx.textBaseline = "middle";
            // The FFT split can leave only a few lines of text in the time plot.
            const yDivisions = Math.max(1, Math.min(5, Math.floor(ph / 16)));
            for (var gy = 0; gy <= yDivisions; gy++) {
                var y = padT + (ph * gy) / yDivisions;
                ctx.strokeStyle = "rgba(128,128,128,.16)";
                ctx.beginPath();
                ctx.moveTo(padL, y);
                ctx.lineTo(padL + pw, y);
                ctx.stroke();
                if (!norm && (gy === 0 || ph >= 14)) {
                    var val = chartState.y.max - (VP.span(chartState.y) * gy) / yDivisions;
                    ctx.fillStyle = descColor;
                    ctx.textAlign = "right";
                    ctx.fillText(axisText(val), padL - 7, y);
                }
            }
            const firstTick = VP.timeTick(chartState.x.min, xSpan);
            const tickWidth = ctx.measureText(firstTick).width;
            // Leave room for the last timestamp to move in from the canvas edge.
            const rightLimit = w - tickWidth / 2 - 2;
            const tickSpacing = tickWidth + 8 + Math.max(0, padL + pw - rightLimit);
            const xDivisions = Math.max(1, Math.min(4, Math.floor(pw / tickSpacing)));
            for (var gx = 0; gx <= xDivisions; gx++) {
                var x = padL + (pw * gx) / xDivisions,
                    tt = chartState.x.min + (xSpan * gx) / xDivisions;
                ctx.strokeStyle = "rgba(128,128,128,.11)";
                ctx.beginPath();
                ctx.moveTo(x, padT);
                ctx.lineTo(x, padT + ph);
                ctx.stroke();
                ctx.textAlign = "center";
                ctx.fillStyle = descColor;
                const labelX = Math.min(x, rightLimit);
                if (gx === 0 || pw >= tickSpacing) {
                    ctx.fillText(gx === 0 ? firstTick : VP.timeTick(tt, xSpan), labelX, padT + ph + 18);
                }
            }
            // Fills the noise band, strokes the trend line with the current dash, returns the last visible sample.
            function paintBanded(s, color, left, right) {
                const { xs, ys, bands } = s.banded,
                    alpha = ctx.globalAlpha;
                ctx.fillStyle = color;
                ctx.globalAlpha = alpha * 0.28;
                for (const band of bands) {
                    const n = band.xs.length;
                    if (band.xs[n - 1] < left || band.xs[0] > right) continue;
                    ctx.beginPath();
                    ctx.moveTo(band.xs[0] + s.dx, screenY(s, band.top[0]));
                    for (let k = 1; k < n; k++) ctx.lineTo(band.xs[k] + s.dx, screenY(s, band.top[k]));
                    for (let k = n - 1; k >= 0; k--) ctx.lineTo(band.xs[k] + s.dx, screenY(s, band.bottom[k]));
                    ctx.closePath();
                    ctx.fill();
                }
                ctx.globalAlpha = alpha;
                ctx.beginPath();
                const from = Math.max(0, inspection.lowerNumber(xs, left) - 1),
                    to = Math.min(xs.length, inspection.lowerNumber(xs, right, null, true) + 1);
                let started = false;
                for (let j = from; j < to; j++) {
                    if (Number.isNaN(ys[j])) {
                        started = false;
                        continue;
                    }
                    if (started) ctx.lineTo(xs[j] + s.dx, screenY(s, ys[j]));
                    else {
                        ctx.moveTo(xs[j] + s.dx, screenY(s, ys[j]));
                        started = true;
                    }
                }
                ctx.stroke();
                let i = inspection.lowerBound(s.raw, chartState.x.max);
                if (i >= s.raw.length || s.raw[i].t > chartState.x.max) i--;
                while (i >= 0 && s.raw[i].v === null) i--;
                return i >= 0 && s.raw[i].t >= chartState.x.min ? i : null;
            }
            // The smooth-follow edge trails committed data, so a marker on the last visible sample would slide left
            // and snap back whenever a sparse sample crosses it. Pin it where the drawn line meets the edge instead.
            function edgeHead(xs, ys, right, indices, gap) {
                const k = inspection.lowerNumber(xs, right, indices, true);
                if (k <= 0 || k >= (indices ? indices.length : xs.length)) return null;
                const a = indices ? indices[k - 1] : k - 1,
                    b = indices ? indices[k] : k;
                if (gap(a) || gap(b)) return null;
                return {
                    x: right,
                    y: xs[b] === xs[a] ? ys[b] : ys[a] + ((ys[b] - ys[a]) * (right - xs[a])) / (xs[b] - xs[a])
                };
            }
            function lastBandedHead(banded, left, right) {
                for (
                    let j = Math.min(banded.xs.length, inspection.lowerNumber(banded.xs, right, null, true)) - 1;
                    j >= 0;
                    j--
                ) {
                    if (banded.xs[j] < left) break;
                    if (!Number.isNaN(banded.ys[j])) return { x: banded.xs[j], y: banded.ys[j] };
                }
                return null;
            }
            ctx.save();
            ctx.beginPath();
            ctx.rect(padL, padT, pw, ph);
            ctx.clip();
            if (
                analysisRange &&
                Number.isFinite(analysisRange.min) &&
                Number.isFinite(analysisRange.max) &&
                analysisRange.max >= analysisRange.min &&
                analysisRange.max >= chartState.x.min &&
                analysisRange.min <= chartState.x.max
            ) {
                const x0 = padL + Math.max(0, (analysisRange.min - chartState.x.min) * pxPerMs);
                const x1 = padL + Math.min(pw, (analysisRange.max - chartState.x.min) * pxPerMs);
                const bandW = Math.max(1, x1 - x0);
                ctx.save();
                if (bandW >= pw * 0.97) {
                    ctx.fillStyle = focus;
                    ctx.globalAlpha = 0.24;
                    ctx.fillRect(padL, padT, pw, 2.5);
                } else {
                    ctx.fillStyle = focus;
                    ctx.globalAlpha = 0.08;
                    ctx.fillRect(x0, padT, bandW, ph);
                    ctx.strokeStyle = focus;
                    ctx.globalAlpha = 0.55;
                    ctx.lineWidth = 1;
                    ctx.setLineDash([4, 3]);
                    ctx.beginPath();
                    if (analysisRange.min >= chartState.x.min) {
                        ctx.moveTo(x0, padT);
                        ctx.lineTo(x0, padT + ph);
                    }
                    if (analysisRange.max <= chartState.x.max) {
                        ctx.moveTo(x1, padT);
                        ctx.lineTo(x1, padT + ph);
                    }
                    ctx.stroke();
                }
                ctx.setLineDash([]);
                ctx.font = "600 9px " + fontFam;
                const tag = "FFT";
                const tw = ctx.measureText(tag).width + 8;
                const tx = Math.max(padL + 3, Math.min(x0 + 3, padL + pw - tw - 3));
                const ty = padT + 4;
                ctx.fillStyle = background;
                ctx.globalAlpha = 0.86;
                ctx.fillRect(tx, ty, tw, 13);
                ctx.strokeStyle = focus;
                ctx.globalAlpha = 0.6;
                ctx.lineWidth = 1;
                ctx.strokeRect(tx, ty, tw, 13);
                ctx.fillStyle = focus;
                ctx.globalAlpha = 0.95;
                ctx.textAlign = "left";
                ctx.textBaseline = "middle";
                ctx.fillText(tag, tx + 4, ty + 6.5);
                ctx.restore();
            }
            chartState.curveGeometry.value
                .slice()
                .sort((a, b) => Number(a.name === selected) - Number(b.name === selected))
                .forEach(function (s) {
                    const index = series.findIndex((item) => item.item.name === s.name);
                    const appearance = styleFor
                        ? styleFor(s.name)
                        : { color: colorFor(series[index].idx), line: "solid" };
                    ctx.strokeStyle = appearance.color;
                    ctx.setLineDash(appearance.line === "dashed" ? [8, 4] : appearance.line === "dotted" ? [2, 4] : []);
                    ctx.globalAlpha = selected && selected !== s.name ? 0.4 : 1;
                    ctx.lineWidth = selected === s.name ? 3 : 1.7;
                    ctx.lineJoin = "round";
                    var started = false,
                        last = null;
                    const left = padL - s.dx,
                        right = padL + pw - s.dx;
                    if (s.banded) {
                        last = paintBanded(s, appearance.color, left, right);
                    } else {
                        ctx.beginPath();
                        const from = Math.max(0, inspection.lowerNumber(s.xs, left, s.drawing) - 1),
                            to = Math.min(s.drawing.length, inspection.lowerNumber(s.xs, right, s.drawing, true) + 1);
                        for (let j = from; j < to; j++) {
                            const i = s.drawing[j],
                                raw = s.raw[i];
                            if (raw.v === null) {
                                started = false;
                                continue;
                            }
                            const x = s.xs[i] + s.dx,
                                y = screenY(s, s.ys[i]);
                            if (started) ctx.lineTo(x, y);
                            else {
                                ctx.moveTo(x, y);
                                started = true;
                            }
                            if (raw.t >= chartState.x.min && raw.t <= chartState.x.max) last = i;
                        }
                        ctx.stroke();
                    }
                    if (last !== null) {
                        const head = (chartState.smoothFollowing &&
                            (s.banded
                                ? edgeHead(s.banded.xs, s.banded.ys, right, null, (i) => Number.isNaN(s.banded.ys[i]))
                                : edgeHead(s.xs, s.ys, right, s.drawing, (i) => s.raw[i].v === null))) ||
                            (s.banded && lastBandedHead(s.banded, left, right)) || {
                                x: s.xs[last],
                                y: s.ys[last]
                            };
                        ctx.fillStyle = appearance.color;
                        ctx.beginPath();
                        ctx.arc(head.x + s.dx, screenY(s, head.y), 2.8, 0, Math.PI * 2);
                        ctx.fill();
                    }
                });
            ctx.restore();
            primitives.drawAxisHover(ctx, chartState.hoverAxis, chartState.geometry, focus, dpr);
            drawCrosshair({ background: background, focus: focus });
            const pointsEl = $("points"),
                rangeEl = $("range"),
                pointsText = t("lw.points", { n: total }),
                rangeText = norm
                    ? t("lw.normalized")
                    : axisText(chartState.y.min) + " ～ " + axisText(chartState.y.max);
            if (pointsEl.textContent !== pointsText) pointsEl.textContent = pointsText;
            if (rangeEl.textContent !== rangeText) rangeEl.textContent = rangeText;
        }

        paint();
    }
    return { paint: paintChart };
});
