"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports)
        module.exports = factory(require("./chartPrimitives"), require("./fftEngine"), require("./fftAnalysis"));
    else
        root.EmberProbeFftChart = factory(
            root.EmberProbeChartPrimitives,
            root.EmberProbeFftEngine,
            root.EmberProbeFftAnalysis
        );
})(globalThis, function (primitives, engine, fftAnalysis) {
    const frequency = fftAnalysis.formatFrequency;
    const amplitude = fftAnalysis.formatAmplitude;
    const period = fftAnalysis.formatPeriod;
    const scalar = fftAnalysis.scalar;

    function strokeCoords(ctx, coords) {
        if (coords.length < 2) return;
        ctx.beginPath();
        ctx.moveTo(coords[0], coords[1]);
        for (let i = 2; i < coords.length; i += 2) ctx.lineTo(coords[i], coords[i + 1]);
        ctx.stroke();
    }

    function fillSpectrumArea(ctx, coords, padT, padBLine, color) {
        if (coords.length < 4) return;
        const grad = ctx.createLinearGradient(0, padT, 0, padBLine);
        grad.addColorStop(0, color);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        ctx.save();
        ctx.globalAlpha = 0.16;
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(coords[0], padBLine);
        for (let i = 0; i < coords.length; i += 2) ctx.lineTo(coords[i], coords[i + 1]);
        ctx.lineTo(coords[coords.length - 2], padBLine);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
    }

    function drawRoundedBox(ctx, x, y, w, h, r) {
        const radius = Math.min(r, w / 2, h / 2);
        ctx.beginPath();
        ctx.moveTo(x + radius, y);
        ctx.lineTo(x + w - radius, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
        ctx.lineTo(x + w, y + h - radius);
        ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
        ctx.lineTo(x + radius, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
        ctx.lineTo(x, y + radius);
        ctx.quadraticCurveTo(x, y, x + radius, y);
        ctx.closePath();
    }

    function effectiveFocusName(series, state) {
        if (state.hoverName && series.some((s) => s.name === state.hoverName)) return state.hoverName;
        return state.focusedName || "";
    }

    function seriesMags(s) {
        if (s.displayPower) return { arr: s.displayPower, isPower: true, version: s.powerVersion ?? 0 };
        return { arr: s.displayMagnitudes || s.magnitudes, isPower: false, version: 0 };
    }

    function seriesHold(s) {
        if (s.peakHoldPower) return { arr: s.peakHoldPower, isPower: true, version: s.peakHoldVersion ?? 0 };
        const arr = s.peakHoldMagnitudes || null;
        return { arr, isPower: false, version: arr ? (s.peakHoldVersion ?? 0) : 0 };
    }

    function toDbPower(power, floorDb = engine.DB_FLOOR) {
        if (!Number.isFinite(power) || power <= 0) return floorDb;
        return Math.max(floorDb, 10 * Math.log10(power));
    }

    function summaryPeakDb(summary) {
        if (!summary || summary.empty || !(summary.maxAmp > 0)) return -Infinity;
        return (summary.isPower ? 10 : 20) * Math.log10(summary.maxAmp);
    }

    function summaryBounds(summary, db, floorDb = engine.DB_FLOOR) {
        if (!summary || summary.empty) return null;
        if (summary.isPower) {
            return {
                min: db ? toDbPower(summary.minAmp, floorDb) : Math.sqrt(summary.minAmp),
                max: db ? toDbPower(summary.maxAmp, floorDb) : Math.sqrt(summary.maxAmp)
            };
        }
        return {
            min: db ? engine.toDb(summary.minAmp, floorDb) : summary.minAmp,
            max: db ? engine.toDb(summary.maxAmp, floorDb) : summary.maxAmp
        };
    }

    function computeAutoY(min, max, db, floorDb = engine.DB_FLOOR) {
        if (db) return fftAnalysis.snapDbAutoRange(min, max, floorDb);
        if (min > max) return { min: 0, max: 1 };
        return { min: 0, max: max > 0 ? max * 1.15 : 1 };
    }

    function computeGlobalMax(s, mags, isPower, rawMax, minBin, start, end, last) {
        if (start <= minBin && end >= last) return rawMax;
        const peaks = s.peaks;
        if (peaks?.length) {
            const p0 = peaks[0].amplitude;
            const peakMax = isPower ? p0 * p0 : p0;
            let gm = rawMax > peakMax ? rawMax : peakMax;
            if (minBin === 0 && mags[0] > gm) gm = mags[0];
            return gm;
        }
        let gm = rawMax;
        for (let i = minBin; i < start; i++) if (mags[i] > gm) gm = mags[i];
        for (let i = end + 1; i <= last; i++) if (mags[i] > gm) gm = mags[i];
        return gm;
    }

    function buildCacheKey(series, analysis, state, padL, w, h) {
        const parts = [
            state.xScale,
            state.yMode,
            state.autoY ? 1 : 0,
            state.viewX ? state.viewX.min + ":" + state.viewX.max : "",
            !state.autoY && state.viewY ? state.viewY.min + ":" + state.viewY.max : "",
            padL,
            w,
            h
        ];
        for (const s of series) {
            const style = analysis.styleFor(s.name);
            parts.push(
                s.name,
                s.fftSize,
                s.df,
                analysis.getGain(s.name),
                style.color,
                style.line || "",
                style.width || ""
            );
        }
        return parts.join("|");
    }

    function signalRefsMatch(cached, series) {
        if (!cached || cached.seriesRefs.length !== series.length) return false;
        for (let i = 0; i < series.length; i++) {
            const ref = cached.seriesRefs[i];
            const s = series[i];
            const m = seriesMags(s);
            if (ref.s !== s || ref.mags !== m.arr || ref.powerVersion !== m.version) return false;
        }
        return true;
    }

    function makeHoldScaler(holdArr, holdIsPower, gain, rms, last) {
        if (!holdArr) return null;
        return holdIsPower
            ? (bin) => engine.scaleAmplitude(Math.sqrt(holdArr[bin]), gain, rms, bin === 0 || bin === last)
            : (bin) => engine.scaleAmplitude(holdArr[bin], gain, rms, bin === 0 || bin === last);
    }

    function syncCacheFocusAndHold(cache, series, analysis, state, padL, padT, pw, ph) {
        const focusName = effectiveFocusName(series, state);
        const focusedCurve = cache.curves.find((c) => c.s.name === focusName) || cache.curves[0];
        const focusChanged = cache.focusedSeries !== focusedCurve.s;
        if (focusChanged) {
            for (const c of cache.curves) c.focused = c === focusedCurve;
            cache.focusedSeries = focusedCurve.s;
            cache.ordered = cache.curves.slice().sort((a, b) => Number(a.focused) - Number(b.focused));
            if (focusedCurve.globalMax === null) {
                focusedCurve.globalMax = computeGlobalMax(
                    focusedCurve.s,
                    focusedCurve.mags,
                    focusedCurve.isPower,
                    focusedCurve.rawMax,
                    cache.log ? 1 : 0,
                    focusedCurve.start,
                    focusedCurve.end,
                    focusedCurve.mags.length - 1
                );
            }
            cache.baseLayer = null;
        }
        const h = seriesHold(focusedCurve.s);
        const holdChanged =
            focusedCurve.holdMags !== h.arr ||
            focusedCurve.holdIsPower !== h.isPower ||
            focusedCurve.holdVersion !== h.version ||
            (h.arr && !focusedCurve.holdCoords);
        if (!holdChanged) return true;
        const holdSummary = h.arr
            ? fftAnalysis.summarizeCurveColumns(
                  focusedCurve.start,
                  focusedCurve.end,
                  focusedCurve.s.df,
                  cache.log,
                  h.arr,
                  focusedCurve.effGain,
                  focusedCurve.rms,
                  cache.x.min,
                  cache.xSpan,
                  padL,
                  pw,
                  h.isPower
              )
            : null;
        if (cache.db && holdSummary) {
            const holdPeakDb = summaryPeakDb(holdSummary);
            if (holdPeakDb > cache.maxSignalDb && engine.dynamicDbFloor(holdPeakDb) !== cache.floorDb) return false;
        }
        if (state.autoY) {
            let min = cache.signalMin;
            let max = cache.signalMax;
            const hb = summaryBounds(holdSummary, cache.db, cache.floorDb);
            if (hb) {
                if (hb.min < min) min = hb.min;
                if (hb.max > max) max = hb.max;
            }
            const nextY = computeAutoY(min, max, cache.db, cache.floorDb);
            if (nextY.min !== cache.y.min || nextY.max !== cache.y.max) return false;
        }
        focusedCurve.holdMags = h.arr;
        focusedCurve.holdIsPower = h.isPower;
        focusedCurve.holdVersion = h.version;
        focusedCurve.holdScaled = makeHoldScaler(
            h.arr,
            h.isPower,
            focusedCurve.effGain,
            focusedCurve.rms,
            focusedCurve.mags.length - 1
        );
        focusedCurve.holdDirect = holdSummary ? holdSummary.direct : true;
        focusedCurve.holdCoords = holdSummary
            ? fftAnalysis.projectColumnSummary(holdSummary, cache.db, cache.floorDb, cache.y.max, cache.ySpan, padT, ph)
            : null;
        cache.baseLayer = null;
        return true;
    }

    function buildRenderCache(series, analysis, state, padL, padT, pw, ph, w, h, key) {
        const { xScale, yMode } = state;
        const log = xScale === "log";
        const db = fftAnalysis.isLogYMode(yMode);
        const rawRms = yMode === "rms";
        const project = log ? Math.log10 : (v) => v;
        const inverse = log ? (v) => 10 ** v : (v) => v;
        const domain = {
            min: log ? Math.log10(Math.min(...series.map((s) => s.df))) : 0,
            max: project(Math.max(...series.map((s) => s.nyquistHz)))
        };
        // A slower channel may be all that remains after hiding a trace or reconnecting.
        if (state.viewX && (state.viewX.min >= domain.max || state.viewX.max <= domain.min)) state.viewX = null;
        const x = state.viewX || domain;
        const xSpan = x.max - x.min || 1;
        const focusName = effectiveFocusName(series, state);
        const focusedSeries = series.find((s) => s.name === focusName) || series[0];

        let maxSignalDb = -Infinity;
        const curves = series.map((s) => {
            const gain = analysis.getGain(s.name);
            const { effGain, rms } = fftAnalysis.yModeTransform(s, gain, yMode);
            const mInfo = seriesMags(s);
            const hInfo = seriesHold(s);
            const mags = mInfo.arr;
            const isPower = mInfo.isPower;
            const holdMags = hInfo.arr;
            const holdIsPower = hInfo.isPower;
            const last = mags.length - 1;
            const minBin = log ? 1 : 0;
            const start = Math.max(minBin, Math.floor(inverse(x.min) / s.df));
            const end = Math.min(last, Math.ceil(inverse(x.max) / s.df));
            const scaled = isPower
                ? (bin) => engine.scaleAmplitude(Math.sqrt(mags[bin]), effGain, rms, bin === 0 || bin === last)
                : (bin) => engine.scaleAmplitude(mags[bin], effGain, rms, bin === 0 || bin === last);
            const rawScaled = isPower
                ? (bin) => engine.scaleAmplitude(Math.sqrt(mags[bin]), gain, rawRms, bin === 0 || bin === last)
                : (bin) => engine.scaleAmplitude(mags[bin], gain, rawRms, bin === 0 || bin === last);
            const holdScaled = makeHoldScaler(holdMags, holdIsPower, effGain, rms, last);
            const focused = s.name === focusedSeries.name;
            const summary = fftAnalysis.summarizeCurveColumns(
                start,
                end,
                s.df,
                log,
                mags,
                effGain,
                rms,
                x.min,
                xSpan,
                padL,
                pw,
                isPower
            );
            const holdSummary =
                focused && holdMags
                    ? fftAnalysis.summarizeCurveColumns(
                          start,
                          end,
                          s.df,
                          log,
                          holdMags,
                          effGain,
                          rms,
                          x.min,
                          xSpan,
                          padL,
                          pw,
                          holdIsPower
                      )
                    : null;
            if (db) {
                const sp = summaryPeakDb(summary);
                if (sp > maxSignalDb) maxSignalDb = sp;
                const hp = summaryPeakDb(holdSummary);
                if (hp > maxSignalDb) maxSignalDb = hp;
            }
            const globalMax = focused
                ? computeGlobalMax(s, mags, isPower, summary.rawMax, minBin, start, end, last)
                : null;
            return {
                s,
                focused,
                style: analysis.styleFor(s.name),
                gain,
                effGain,
                rms,
                mags,
                isPower,
                powerVersion: mInfo.version,
                holdMags,
                holdIsPower,
                holdVersion: hInfo.version,
                scaled,
                rawScaled,
                value: null,
                holdScaled,
                start,
                end,
                rawMax: summary.rawMax,
                globalMax,
                direct: summary.direct,
                holdDirect: holdSummary ? holdSummary.direct : true,
                summary,
                holdSummary,
                coords: null,
                holdCoords: null
            };
        });

        const floorDb = db ? engine.dynamicDbFloor(maxSignalDb) : engine.DB_FLOOR;
        let signalMin = Infinity;
        let signalMax = -Infinity;
        let min = Infinity;
        let max = -Infinity;
        for (const c of curves) {
            c.value = db ? (bin) => engine.toDb(c.scaled(bin), floorDb) : c.scaled;
            if (state.autoY && !c.summary.empty) {
                const sb = summaryBounds(c.summary, db, floorDb);
                if (sb.min < signalMin) signalMin = sb.min;
                if (sb.max > signalMax) signalMax = sb.max;
                if (sb.min < min) min = sb.min;
                if (sb.max > max) max = sb.max;
                const hb = summaryBounds(c.holdSummary, db, floorDb);
                if (hb) {
                    if (hb.min < min) min = hb.min;
                    if (hb.max > max) max = hb.max;
                }
            }
        }

        const y = state.autoY
            ? computeAutoY(min, max, db, floorDb)
            : state.viewY || { min: db ? floorDb : 0, max: db ? 0 : 1 };
        const ySpan = y.max - y.min || 1;

        for (const c of curves) {
            c.coords = fftAnalysis.projectColumnSummary(c.summary, db, floorDb, y.max, ySpan, padT, ph);
            if (c.holdSummary) {
                c.holdCoords = fftAnalysis.projectColumnSummary(c.holdSummary, db, floorDb, y.max, ySpan, padT, ph);
            }
            c.summary = null;
            c.holdSummary = null;
        }

        const xTicks = log
            ? fftAnalysis.logTicks(x.min, x.max, pw)
            : fftAnalysis.linearTicks(x.min, x.max, Math.max(2, Math.floor(pw / 88)));
        const yTicks = db
            ? fftAnalysis.dbTicks(y.min, y.max, Math.max(2, Math.floor(ph / 34)))
            : fftAnalysis.linearTicks(y.min, y.max, Math.max(2, Math.floor(ph / 34)));

        return {
            key,
            seriesRefs: curves.map((c) => ({
                s: c.s,
                mags: c.mags,
                powerVersion: c.powerVersion
            })),
            domain,
            x,
            y,
            floorDb,
            maxSignalDb,
            signalMin,
            signalMax,
            xSpan,
            ySpan,
            log,
            db,
            focusedSeries,
            curves,
            ordered: curves.slice().sort((a, b) => Number(a.focused) - Number(b.focused)),
            xTicks,
            yTicks,
            w,
            h,
            baseLayer: null
        };
    }

    function paintStaticLayer(ctx, cache, state, layout, colors) {
        const { x, y, xSpan, ySpan, log, db, curves, ordered, xTicks, yTicks } = cache;
        const { padL, padT, pw, ph, dpr } = layout;
        const { fg, desc, bg, focusColor, font } = colors;
        const { yMode } = state;
        const project = log ? Math.log10 : (v) => v;
        const px = (v) => padL + (pw * (v - x.min)) / xSpan;
        const py = (v) => padT + (ph * (y.max - v)) / ySpan;
        const crisp = (v) => (Math.floor(v * dpr) + 0.5) / dpr;
        const markerHits = [];
        const peakHits = [];

        // Grid & nice ticks
        ctx.save();
        ctx.font = "10px " + font;
        ctx.textBaseline = "middle";
        ctx.lineWidth = 1 / dpr;

        // Minor vertical grid lines (log sub-decades)
        ctx.beginPath();
        for (const tick of xTicks) {
            if (tick.major) continue;
            const u = crisp(px(tick.pos));
            if (u < padL - 0.5 || u > padL + pw + 0.5) continue;
            ctx.moveTo(u, padT);
            ctx.lineTo(u, padT + ph);
        }
        ctx.strokeStyle = fg;
        ctx.globalAlpha = 0.07;
        ctx.stroke();

        // Major vertical & horizontal grid lines
        ctx.beginPath();
        for (const tick of xTicks) {
            if (!tick.major) continue;
            const u = crisp(px(tick.pos));
            if (u < padL - 0.5 || u > padL + pw + 0.5) continue;
            ctx.moveTo(u, padT);
            ctx.lineTo(u, padT + ph);
        }
        for (const tick of yTicks) {
            const v = crisp(py(tick.pos));
            if (v < padT - 0.5 || v > padT + ph + 0.5) continue;
            ctx.moveTo(padL, v);
            ctx.lineTo(padL + pw, v);
        }
        ctx.strokeStyle = fg;
        ctx.globalAlpha = 0.16;
        ctx.stroke();

        // Subtle 0 dB reference line when visible
        if (db && y.min <= 0 && y.max >= 0) {
            const y0 = crisp(py(0));
            ctx.save();
            ctx.setLineDash([4, 4]);
            ctx.strokeStyle = fg;
            ctx.globalAlpha = 0.28;
            ctx.beginPath();
            ctx.moveTo(padL, y0);
            ctx.lineTo(padL + pw, y0);
            ctx.stroke();
            ctx.restore();
        }

        // Axis borders (left + bottom)
        ctx.beginPath();
        ctx.moveTo(crisp(padL), padT);
        ctx.lineTo(crisp(padL), crisp(padT + ph));
        ctx.lineTo(padL + pw, crisp(padT + ph));
        ctx.strokeStyle = fg;
        ctx.globalAlpha = 0.28;
        ctx.stroke();

        // Axis labels
        ctx.globalAlpha = 1;
        ctx.fillStyle = desc;
        let lastLabelRight = -Infinity;
        for (const tick of xTicks) {
            if (!tick.showLabel) continue;
            const u = px(tick.pos);
            if (u < padL - 1 || u > padL + pw + 1) continue;
            const label = frequency(tick.value);
            const width = ctx.measureText(label).width;
            let align = "center";
            let left = u - width / 2;
            if (left < padL) {
                align = "left";
                left = u;
            } else if (u + width / 2 > padL + pw) {
                align = "right";
                left = u - width;
            }
            if (left < lastLabelRight + 8) continue;
            ctx.textAlign = align;
            ctx.fillText(label, u, padT + ph + 13);
            lastLabelRight = left + width;
        }
        ctx.textAlign = "right";
        for (const tick of yTicks) {
            const v = py(tick.pos);
            if (v < padT - 1 || v > padT + ph + 1) continue;
            ctx.fillText(amplitude(tick.value, yMode), padL - 7, v, padL - 9);
        }
        ctx.restore();

        // Clipped plot region
        const focusedCurve = curves.find((c) => c.focused) || curves[0];
        const multi = curves.length > 1;
        ctx.save();
        ctx.beginPath();
        ctx.rect(padL, padT, pw, ph);
        ctx.clip();

        // Optional harmonic guides (2f..5f anchored to M1 or focused P1)
        const markers = state.markers || [];
        if (state.showHarmonics) {
            const baseHz = markers[0]?.freqHz ?? focusedCurve.s.peaks?.[0]?.freqHz;
            const harmonics = fftAnalysis.computeHarmonics(baseHz, focusedCurve.s.nyquistHz, 5);
            if (harmonics.length) {
                ctx.save();
                ctx.font = "9.5px " + font;
                ctx.textAlign = "center";
                ctx.textBaseline = "middle";
                for (const harmonic of harmonics) {
                    const u = px(project(harmonic.freqHz));
                    if (u < padL || u > padL + pw) continue;
                    ctx.save();
                    ctx.setLineDash([3, 3]);
                    ctx.strokeStyle = focusColor;
                    ctx.globalAlpha = 0.42;
                    ctx.lineWidth = 1;
                    ctx.beginPath();
                    ctx.moveTo(crisp(u), padT);
                    ctx.lineTo(crisp(u), padT + ph);
                    ctx.stroke();
                    ctx.restore();
                    const tag = harmonic.order + "f";
                    const tw = ctx.measureText(tag).width + 8;
                    const tx = Math.max(padL + 2, Math.min(u - tw / 2, padL + pw - tw - 2));
                    const ty = padT + ph - 16;
                    ctx.fillStyle = bg;
                    ctx.globalAlpha = 0.88;
                    drawRoundedBox(ctx, tx, ty, tw, 13, 3);
                    ctx.fill();
                    ctx.strokeStyle = focusColor;
                    ctx.globalAlpha = 0.55;
                    ctx.lineWidth = 1;
                    ctx.stroke();
                    ctx.globalAlpha = 0.92;
                    ctx.fillStyle = focusColor;
                    ctx.fillText(tag, tx + tw / 2, ty + 6.5);
                }
                ctx.restore();
            }
        }

        // Draw cached curves (hovered or focused last so it stays crisp on top)
        const hasHover = !!state.hoverName && curves.some((c) => c.s.name === state.hoverName);
        const drawOrder = hasHover
            ? curves.slice().sort((a, b) => Number(a.s.name === state.hoverName) - Number(b.s.name === state.hoverName))
            : ordered;
        for (const c of drawOrder) {
            const isHovered = hasHover && c.s.name === state.hoverName;
            const dash = c.style.dash ?? (c.style.line === "dashed" ? [8, 4] : c.style.line === "dotted" ? [2, 4] : []);
            if (c.focused && c.holdCoords) {
                ctx.save();
                ctx.strokeStyle = c.style.color;
                ctx.lineWidth = 1.1;
                ctx.lineJoin = c.holdDirect ? "round" : "bevel";
                ctx.globalAlpha = hasHover && !isHovered ? 0.2 : 0.52;
                ctx.setLineDash([4, 3]);
                strokeCoords(ctx, c.holdCoords);
                ctx.restore();
            }
            if (isHovered || (!hasHover && c.focused)) fillSpectrumArea(ctx, c.coords, padT, padT + ph, c.style.color);
            ctx.save();
            ctx.strokeStyle = c.style.color;
            ctx.lineWidth = isHovered ? 3 : !hasHover && c.focused ? 1.8 : 1.2;
            ctx.lineJoin = c.direct ? "round" : "bevel";
            ctx.globalAlpha = hasHover ? (isHovered ? 1 : 0.3) : multi && !c.focused ? 0.48 : 1;
            ctx.setLineDash(dash);
            strokeCoords(ctx, c.coords);
            ctx.restore();
        }

        // Peak badges (P1..P3 on focused channel)
        if (state.showPeaks !== false) {
            const boxes = [];
            const topSafe = padT + (markers.length ? 22 : 10);
            ctx.save();
            ctx.font = "10px " + font;
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            for (const [index, peak] of (focusedCurve.s.peaks || []).slice(0, 3).entries()) {
                const v = focusedCurve.value(peak.bin);
                const left = px(project(peak.freqHz));
                const top = py(v);
                if (left < padL || left > padL + pw || top < padT || top > padT + ph) continue;
                ctx.fillStyle = focusedCurve.style.color;
                ctx.strokeStyle = bg;
                ctx.lineWidth = 1.2;
                ctx.beginPath();
                ctx.moveTo(left, top - 3.5);
                ctx.lineTo(left + 3.5, top);
                ctx.lineTo(left, top + 3.5);
                ctx.lineTo(left - 3.5, top);
                ctx.closePath();
                ctx.fill();
                ctx.stroke();

                const text = "P" + (index + 1) + " " + frequency(peak.freqHz);
                const width = ctx.measureText(text).width + 10;
                if (width > pw) continue;
                const candidates = [
                    [0, -16],
                    [width * 0.55 + 10, -16],
                    [0, 17],
                    [width * 0.55 + 10, 17],
                    [width + 14, -16],
                    [width + 14, 17],
                    [0, -37],
                    [0, 38]
                ];
                for (const [dx, dy] of candidates) {
                    const a = Math.max(padL + 3, Math.min(left + dx - width / 2, padL + pw - width - 3));
                    const b = top + dy;
                    if (
                        b < topSafe ||
                        b > padT + ph - 12 ||
                        boxes.some((r) => a < r.right + 5 && a + width > r.left - 5 && Math.abs(b - r.y) < 21)
                    )
                        continue;
                    boxes.push({ left: a, right: a + width, y: b });
                    const cx = Math.max(a, Math.min(left, a + width));
                    const cy = b > top ? b - 8 : b + 8;
                    if (Math.hypot(cx - left, cy - top) > 7) {
                        ctx.save();
                        ctx.strokeStyle = focusedCurve.style.color;
                        ctx.globalAlpha = 0.55;
                        ctx.lineWidth = 1;
                        ctx.beginPath();
                        ctx.moveTo(left, top);
                        ctx.lineTo(cx, cy);
                        ctx.stroke();
                        ctx.restore();
                    }
                    ctx.save();
                    ctx.fillStyle = bg;
                    ctx.globalAlpha = 0.92;
                    drawRoundedBox(ctx, a, b - 8, width, 16, 4);
                    ctx.fill();
                    ctx.strokeStyle = focusedCurve.style.color;
                    ctx.globalAlpha = 0.65;
                    ctx.lineWidth = 1;
                    ctx.stroke();
                    ctx.restore();
                    ctx.fillStyle = fg;
                    ctx.fillText(text, a + 5, b);
                    peakHits.push({
                        index,
                        freqHz: peak.freqHz,
                        left: a - 2,
                        right: a + width + 2,
                        top: b - 10,
                        bottom: b + 10,
                        x: left,
                        y: top
                    });
                    break;
                }
            }
            ctx.restore();
        }

        // Pinned markers (M1, M2) and delta band
        if (markers.length === 2 && (!log || markers.every((m) => m.freqHz > 0))) {
            const u1 = px(project(markers[0].freqHz));
            const u2 = px(project(markers[1].freqHz));
            const bandL = Math.min(u1, u2);
            const bandW = Math.abs(u2 - u1);
            if (bandW > 0.5) {
                ctx.save();
                ctx.fillStyle = focusColor;
                ctx.globalAlpha = 0.08;
                ctx.fillRect(bandL, padT, bandW, ph);
                ctx.restore();
            }
        }
        for (let i = 0; i < markers.length; i++) {
            const m = markers[i];
            if (log && m.freqHz <= 0) continue;
            const u = px(project(m.freqHz));
            if (u < padL - 1 || u > padL + pw + 1) continue;
            ctx.save();
            ctx.strokeStyle = focusColor;
            ctx.lineWidth = 1.25;
            ctx.globalAlpha = 0.9;
            if (i === 1) ctx.setLineDash([5, 3]);
            ctx.beginPath();
            ctx.moveTo(crisp(u), padT);
            ctx.lineTo(crisp(u), padT + ph);
            ctx.stroke();
            ctx.restore();

            const bin = fftAnalysis.markerBin(focusedCurve.s, m.freqHz, log);
            const dotY = bin === null ? NaN : py(focusedCurve.value(bin));
            if (dotY >= padT && dotY <= padT + ph) {
                ctx.save();
                ctx.fillStyle = focusColor;
                ctx.strokeStyle = bg;
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.arc(u, dotY, 3.6, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();
                ctx.restore();
            }

            const tag = "M" + (i + 1);
            ctx.save();
            ctx.font = "600 9.5px " + font;
            const tw = ctx.measureText(tag).width + 8;
            const th = 14;
            const tx = Math.max(padL + 1, Math.min(u - tw / 2, padL + pw - tw - 1));
            const ty = padT + 2;
            drawRoundedBox(ctx, tx, ty, tw, th, 3);
            ctx.fillStyle = focusColor;
            ctx.fill();
            ctx.fillStyle = bg;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(tag, tx + tw / 2, ty + th / 2);
            ctx.restore();
            markerHits.push({ index: i, x: u, left: tx - 3, right: tx + tw + 3, top: ty, bottom: ty + th + 4 });
        }
        ctx.restore();
        return { markerHits, peakHits };
    }

    function drawStaticBase(canvas, ctx, cache, state, layout, colors) {
        const { w, h, dpr } = layout;
        const canOffscreen =
            typeof canvas.ownerDocument?.createElement === "function" && typeof ctx.drawImage === "function";
        if (!canOffscreen) {
            return paintStaticLayer(ctx, cache, state, layout, colors);
        }
        const markers = state.markers || [];
        let markerKey = "";
        for (let i = 0; i < markers.length; i++) markerKey += (i ? "," : "") + markers[i].freqHz;
        const hasHover = !!state.hoverName && cache.curves.some((c) => c.s.name === state.hoverName);
        const baseKey = [
            dpr,
            colors.themeKey,
            colors.fg,
            colors.desc,
            colors.bg,
            colors.focusColor,
            colors.font,
            state.showPeaks !== false ? 1 : 0,
            state.showHarmonics ? 1 : 0,
            cache.focusedSeries.name,
            hasHover ? state.hoverName : "",
            markerKey
        ].join("|");
        let layer = cache.baseLayer;
        if (layer && layer.key === baseKey) {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.drawImage(layer.canvas, 0, 0);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            return { markerHits: layer.markerHits, peakHits: layer.peakHits };
        }
        // Streamed non-interactive frames draw directly to the main canvas to avoid double HiDPI raster/blit bandwidth.
        const interactive = !!(state.pointer || state.boxZoom || state.hoverAxis);
        if (!interactive) {
            cache.baseLayer = null;
            return paintStaticLayer(ctx, cache, state, layout, colors);
        }
        const baseCanvas =
            state.baseLayerCanvas || (state.baseLayerCanvas = canvas.ownerDocument.createElement("canvas"));
        const baseCtx = baseCanvas.getContext?.("2d");
        if (!baseCtx) {
            return paintStaticLayer(ctx, cache, state, layout, colors);
        }
        primitives.prepareCanvas(baseCanvas, baseCtx, w, h, dpr);
        const hits = paintStaticLayer(baseCtx, cache, state, layout, colors);
        layer = cache.baseLayer = { key: baseKey, canvas: baseCanvas, ...hits };
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(layer.canvas, 0, 0);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        return hits;
    }

    function paint(canvas, series, analysis, state, pixelRatio, canvasSize) {
        const ctx = canvas.getContext("2d");
        const size = primitives.prepareCanvas(canvas, ctx, canvasSize?.w, canvasSize?.h, pixelRatio);
        state.geometry = null;
        if (!size || !series.length) {
            state.renderCache = null;
            if (state.baseLayerCanvas) {
                state.baseLayerCanvas.width = 0;
                state.baseLayerCanvas.height = 0;
            }
            return null;
        }
        const { w, h, dpr } = size;
        const padL = Math.max(
            state.yMode === "psd" ? 72 : 56,
            Math.min(96, Math.round(analysis.getPlotPadL?.() ?? 64))
        );
        const padR = 18;
        const padT = 16;
        const padB = 26;
        const pw = w - padL - padR;
        const ph = h - padT - padB;
        if (pw < 20 || ph < 20) return null;

        const cacheKey = buildCacheKey(series, analysis, state, padL, w, h);
        let cache = state.renderCache;
        if (
            !cache ||
            cache.key !== cacheKey ||
            !signalRefsMatch(cache, series) ||
            !syncCacheFocusAndHold(cache, series, analysis, state, padL, padT, pw, ph)
        ) {
            cache = state.renderCache = buildRenderCache(series, analysis, state, padL, padT, pw, ph, w, h, cacheKey);
        }

        const { domain, x, y, floorDb, xSpan, ySpan, log, db, focusedSeries, curves } = cache;
        const { yMode, pointer } = state;
        const project = log ? Math.log10 : (v) => v;
        const inverse = log ? (v) => 10 ** v : (v) => v;
        const px = (v) => padL + (pw * (v - x.min)) / xSpan;
        const py = (v) => padT + (ph * (y.max - v)) / ySpan;
        const crisp = (v) => (Math.floor(v * dpr) + 0.5) / dpr;

        const theme = analysis.getThemeStyle();
        const colors = {
            themeKey: theme.key || "",
            fg: theme.getPropertyValue("--vscode-foreground") || "#ccc",
            desc: theme.getPropertyValue("--vscode-descriptionForeground") || "#999",
            bg: theme.getPropertyValue("--vscode-editor-background") || "#1e1e1e",
            focusColor: theme.getPropertyValue("--vscode-focusBorder") || "#007fd4",
            font: theme.fontFamily || "sans-serif"
        };
        const layout = { padL, padR, padT, padB, pw, ph, w, h, dpr };
        const { markerHits, peakHits } = drawStaticBase(canvas, ctx, cache, state, layout, colors);

        const g = (state.geometry = {
            padL,
            padR,
            padT,
            padB,
            pw,
            ph,
            w,
            h,
            x,
            y,
            domain,
            log,
            db,
            focusedName: focusedSeries.name,
            markerHits: markerHits.slice(),
            peakHits: peakHits.slice()
        });

        const focusedCurve = curves.find((c) => c.focused) || curves[0];
        const { bg, focusColor, font } = colors;
        primitives.drawAxisHover(ctx, state.hoverAxis, g, focusColor, dpr);

        // Dynamic overlay (box zoom & hover dots inside clipped plot region)
        const hasHover =
            !state.boxZoom &&
            pointer &&
            pointer.x >= padL &&
            pointer.x <= padL + pw &&
            pointer.y >= padT &&
            pointer.y <= padT + ph;
        if (!state.boxZoom && !hasHover) return null;

        ctx.save();
        ctx.beginPath();
        ctx.rect(padL, padT, pw, ph);
        ctx.clip();

        if (state.boxZoom) {
            const { x0, y0, x1, y1 } = state.boxZoom;
            const bx = Math.min(x0, x1);
            const by = Math.min(y0, y1);
            const bw = Math.abs(x1 - x0);
            const bh = Math.abs(y1 - y0);
            ctx.save();
            ctx.fillStyle = focusColor;
            ctx.globalAlpha = 0.12;
            ctx.fillRect(bx, by, bw, bh);
            ctx.globalAlpha = 0.85;
            ctx.strokeStyle = focusColor;
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 2]);
            ctx.strokeRect(crisp(bx), crisp(by), bw, bh);
            ctx.restore();
            ctx.restore();
            return null;
        }

        const rawFreqHz = inverse(x.min + ((pointer.x - padL) / pw) * xSpan);
        const snap =
            state.snapPeak !== false
                ? fftAnalysis.snapBin(focusedCurve.s, rawFreqHz, x, pw, log, 8, focusedCurve.globalMax)
                : null;
        const snapped = !!snap?.snapped;
        const freqHz = snapped ? snap.freqHz : rawFreqHz;
        const crossX = snapped ? px(project(freqHz)) : pointer.x;
        const level = y.max - ((pointer.y - padT) / ph) * ySpan;

        const items = [];
        for (const c of curves) {
            if (freqHz > c.s.nyquistHz * (1 + 1e-12) || (log && freqHz < c.s.df * (1 - 1e-12))) continue;
            const maxBin = c.mags.length - 1;
            const bin = Math.max(log ? 1 : 0, Math.min(maxBin, Math.round(freqHz / c.s.df)));
            const amp = c.scaled(bin);
            const dbVal = engine.toDb(amp, floorDb);
            const rawAmp = c.rawScaled(bin);
            const rawDb = engine.toDb(rawAmp, floorDb);
            const holdAmp = c.holdScaled ? c.holdScaled(bin) : null;
            const holdDb = holdAmp !== null ? engine.toDb(holdAmp, floorDb) : null;
            const dotY = py(db ? dbVal : amp);
            if (dotY >= padT - 2 && dotY <= padT + ph + 2) {
                ctx.save();
                ctx.fillStyle = c.style.color;
                ctx.strokeStyle = bg;
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.arc(crossX, dotY, c.focused ? 3.5 : 2.8, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();
                ctx.restore();
            }
            items.push({
                name: c.s.name,
                displayName: analysis.displayName(c.s.name),
                color: c.style.color,
                focused: c.focused,
                amplitude: amp,
                db: dbVal,
                rawDb,
                holdAmplitude: holdAmp,
                holdDb,
                bin
            });
        }
        ctx.restore();

        primitives.drawCrosshairLines(ctx, crossX, pointer.y, g, focusColor);
        primitives.drawAxisBadge(
            ctx,
            frequency(freqHz),
            crossX,
            padT + ph + 13,
            110,
            bg,
            focusColor,
            "center",
            w,
            font
        );
        primitives.drawAxisBadge(ctx, amplitude(level, yMode), 2, pointer.y, padL - 8, bg, focusColor, "left", w, font);
        return { freqHz, periodSec: freqHz > 0 ? 1 / freqHz : null, snapped, crossX, items };
    }

    return { paint, frequency, amplitude, period, scalar };
});
