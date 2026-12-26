"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory(require("./fftEngine"));
    else root.EmberProbeFftAnalysis = factory(root.EmberProbeFftEngine);
})(globalThis, function (engine) {
    const PEAK_HOLD_MODES = Object.freeze(["off", "hold", "decay"]);
    const AVERAGE_COUNTS = Object.freeze([1, 4, 8, 16]);
    const DEFAULT_DECAY_DB_PER_SEC = 8;
    const WINDOW_ENBW = engine.WINDOW_ENBW;

    function windowEnbw(window) {
        return WINDOW_ENBW[window] ?? null;
    }

    function isLogYMode(mode) {
        return mode === "db" || mode === "dbc" || mode === "psd";
    }

    function carrierReference(series) {
        if (!series) return 0;
        const power = series.displayPower;
        const mags = power || series.displayMagnitudes || series.magnitudes;
        if (!mags?.length) return 0;
        const p0 = series.peaks?.[0];
        if (p0 && Number.isInteger(p0.bin) && p0.bin >= 0 && p0.bin < mags.length) {
            const v = power ? Math.sqrt(power[p0.bin]) : mags[p0.bin];
            if (v > 0) return v;
        }
        let best = 0;
        const start = mags.length > 1 ? 1 : 0;
        for (let i = start; i < mags.length; i++) {
            if (mags[i] > best) best = mags[i];
        }
        if (best <= 0 && mags.length > 0) best = mags[0];
        return power ? Math.sqrt(best) : best;
    }

    function yModeTransform(series, gain, yMode) {
        const absGain = gain && Number.isFinite(gain) ? Math.abs(gain) : 0;
        if (yMode === "dbc") {
            const ref = absGain > 0 ? carrierReference(series) : 0;
            return { effGain: ref > 0 ? 1 / ref : 0, rms: false, isLogY: true };
        }
        if (yMode === "psd") {
            const bEff = engine.psdBandwidthHz(series);
            return { effGain: bEff > 0 ? absGain / Math.sqrt(bEff) : 0, rms: true, isLogY: true };
        }
        if (yMode === "db") return { effGain: absGain, rms: false, isLogY: true };
        if (yMode === "rms") return { effGain: absGain, rms: true, isLogY: false };
        return { effGain: absGain, rms: false, isLogY: false };
    }

    function scalar(value) {
        if (!Number.isFinite(value)) return "—";
        const clean = Math.abs(value) < 1e-15 ? 0 : value;
        return String(Number(clean.toPrecision(4)));
    }

    function formatFrequency(value) {
        if (!Number.isFinite(value)) return "—";
        const abs = Math.abs(value);
        if (abs >= 1e6) return scalar(value / 1e6) + " MHz";
        if (abs >= 1000) return scalar(value / 1000) + " kHz";
        return scalar(value) + " Hz";
    }

    function formatPeriod(sec) {
        if (sec == null || !Number.isFinite(sec) || sec <= 0) return "—";
        if (sec >= 1) return scalar(sec) + " s";
        if (sec >= 1e-3) return scalar(sec * 1e3) + " ms";
        if (sec >= 1e-6) return scalar(sec * 1e6) + " µs";
        return scalar(sec * 1e9) + " ns";
    }

    function formatAmplitude(value, mode) {
        if (!Number.isFinite(value)) return "—";
        if (mode === "db") return scalar(value) + " dB";
        if (mode === "dbc") return scalar(value) + " dBc";
        if (mode === "psd") return scalar(value) + " dB/Hz";
        return scalar(value);
    }

    function formatDeltaDb(value) {
        if (!Number.isFinite(value)) return "—";
        const sign = value > 0 ? "+" : "";
        return sign + scalar(value) + " dB";
    }

    function niceStep(span, maxTicks) {
        if (!Number.isFinite(span) || span <= 0) return 1;
        const target = Math.max(1, maxTicks || 1);
        const raw = span / target;
        const magnitude = 10 ** Math.floor(Math.log10(raw));
        const ratio = raw / magnitude;
        if (ratio <= 1) return magnitude;
        if (ratio <= 2) return 2 * magnitude;
        if (ratio <= 5) return 5 * magnitude;
        return 10 * magnitude;
    }

    function linearTicks(min, max, maxTicks = 6) {
        if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return [];
        const step = niceStep(max - min, maxTicks);
        const eps = step * 1e-7;
        const first = Math.ceil((min - eps) / step);
        const last = Math.floor((max + eps) / step);
        const ticks = [];
        for (let k = first; k <= last && ticks.length < 64; k++) {
            const raw = k * step;
            const value = Math.abs(raw) < eps ? 0 : Number(raw.toPrecision(10));
            if (value >= min - eps && value <= max + eps) {
                ticks.push({ value, pos: value, major: true, showLabel: true });
            }
        }
        return ticks;
    }

    function dbTicks(minDb, maxDb, maxTicks = 5) {
        if (!Number.isFinite(minDb) || !Number.isFinite(maxDb) || maxDb <= minDb) return [];
        const span = maxDb - minDb;
        const candidates = [1, 2, 5, 10, 20, 25, 50, 100];
        let step = candidates[candidates.length - 1];
        for (const candidate of candidates) {
            if (span / candidate <= Math.max(1, maxTicks)) {
                step = candidate;
                break;
            }
        }
        const eps = 1e-7;
        const first = Math.ceil((minDb - eps) / step);
        const last = Math.floor((maxDb + eps) / step);
        const ticks = [];
        for (let k = first; k <= last && ticks.length < 64; k++) {
            const value = k * step || 0;
            ticks.push({ value, pos: value, major: true, showLabel: true });
        }
        return ticks;
    }

    function snapDbAutoRange(minDb, maxDb, floorDb = -120) {
        if (!Number.isFinite(minDb) || !Number.isFinite(maxDb) || minDb > maxDb) {
            return { min: floorDb, max: 0 };
        }
        const rawSpan = Math.max(10, maxDb - minDb);
        const step = rawSpan > 40 ? 10 : 5;
        const headroom = Math.max(step * 0.5, rawSpan * 0.1);
        const top = Math.ceil((maxDb + headroom) / step) * step;
        const bottom = Math.max(floorDb, Math.floor((minDb - Math.max(step * 0.4, rawSpan * 0.08)) / step) * step);
        if (top <= bottom) return { min: Math.max(floorDb, bottom - step), max: bottom + step };
        return { min: bottom, max: top };
    }

    function logTicks(logMin, logMax, plotWidth) {
        if (!Number.isFinite(logMin) || !Number.isFinite(logMax) || logMax <= logMin) return [];
        const span = logMax - logMin;
        const decadePx = plotWidth / Math.max(1e-6, span);
        const startDecade = Math.floor(logMin);
        const endDecade = Math.ceil(logMax);
        const eps = 1e-9;
        const ticks = [];
        let labeledCount = 0;
        const includeSub = decadePx >= 28;
        const labelTwoFive = decadePx >= 72;
        for (let d = startDecade; d <= endDecade && ticks.length < 160; d++) {
            const base = 10 ** d;
            const multipliers = includeSub ? [1, 2, 3, 4, 5, 6, 7, 8, 9] : [1];
            for (const m of multipliers) {
                const value = m * base;
                const pos = Math.log10(value);
                if (pos < logMin - eps || pos > logMax + eps) continue;
                const major = m === 1;
                const showLabel = major || (labelTwoFive && (m === 2 || m === 5));
                if (showLabel) labeledCount++;
                ticks.push({ value, pos, major, showLabel });
            }
        }
        if (labeledCount < 2) {
            const lin = linearTicks(10 ** logMin, 10 ** logMax, Math.max(2, Math.floor(plotWidth / 90)));
            return lin
                .filter((tick) => tick.value > 0)
                .map((tick) => ({
                    value: tick.value,
                    pos: Math.log10(tick.value),
                    major: true,
                    showLabel: true
                }));
        }
        return ticks;
    }

    function decimateSpectrum(start, end, projectX, valueAt, xToPx, yToPx, plotLeft, plotWidth) {
        const count = end - start + 1;
        if (count <= 0) return [];
        const points = [];
        if (count <= Math.max(2, Math.floor(plotWidth * 1.5))) {
            for (let i = start; i <= end; i++) {
                points.push({ x: xToPx(projectX(i)), y: yToPx(valueAt(i)) });
            }
            return points;
        }
        let col = null;
        let colX = 0;
        let firstY = 0;
        let minY = 0;
        let maxY = 0;
        let lastY = 0;
        function flush() {
            if (col === null) return;
            points.push({ x: colX, y: firstY });
            if (minY !== firstY) points.push({ x: colX, y: minY });
            if (maxY !== minY && maxY !== firstY) points.push({ x: colX, y: maxY });
            if (lastY !== points[points.length - 1].y) points.push({ x: colX, y: lastY });
        }
        for (let i = start; i <= end; i++) {
            const u = xToPx(projectX(i));
            const v = yToPx(valueAt(i));
            const nextCol = Math.floor(u - plotLeft);
            if (nextCol !== col) {
                flush();
                col = nextCol;
                colX = u;
                firstY = minY = maxY = lastY = v;
            } else {
                if (v < minY) minY = v;
                if (v > maxY) maxY = v;
                lastY = v;
            }
        }
        flush();
        return points;
    }

    // Single-pass column-inversion summary: computes amplitude (or power when isPower=true) extrema
    // per pixel column without Math.log in the bin loop alongside bounds for monotonic autoY.
    function summarizeCurveColumns(start, end, df, log, mags, gain, rms, xMin, xSpan, padL, pw, isPower = false) {
        const count = end - start + 1;
        const gainAbs = gain && Number.isFinite(gain) ? Math.abs(gain) : 0;
        const last = mags.length - 1;
        const invRms = rms ? Math.SQRT1_2 : 1;
        const scaleMid = gainAbs * invRms;
        const gainScale = isPower ? gainAbs * gainAbs : gainAbs;
        const midScale = isPower ? scaleMid * scaleMid : scaleMid;
        if (count <= 0) {
            return {
                direct: true,
                empty: true,
                isPower,
                minAmp: Infinity,
                maxAmp: -Infinity,
                rawMax: 0
            };
        }
        const xScale = pw / xSpan;
        const direct = count <= Math.max(2, Math.floor(pw * 1.5));
        if (direct) {
            let minAmp = Infinity,
                maxAmp = -Infinity,
                rawMax = 0;
            const innerStart = start === 0 ? 1 : start;
            const innerEnd = end === last ? last - 1 : end;
            if (start === 0) {
                const m = mags[0];
                const a = m * gainScale;
                if (a < minAmp) minAmp = a;
                if (a > maxAmp) maxAmp = a;
                if (m > rawMax) rawMax = m;
            }
            if (innerStart <= innerEnd) {
                let mn = mags[innerStart],
                    mx = mn;
                for (let i = innerStart + 1; i <= innerEnd; i++) {
                    const m = mags[i];
                    if (m < mn) mn = m;
                    else if (m > mx) mx = m;
                }
                if (mx > rawMax) rawMax = mx;
                const aMin = mn * midScale,
                    aMax = mx * midScale;
                if (aMin < minAmp) minAmp = aMin;
                if (aMax > maxAmp) maxAmp = aMax;
            }
            if (end === last && end > start) {
                const m = mags[last];
                const a = m * gainScale;
                if (a < minAmp) minAmp = a;
                if (a > maxAmp) maxAmp = a;
                if (m > rawMax) rawMax = m;
            }
            return {
                direct: true,
                empty: false,
                isPower,
                start,
                end,
                df,
                log,
                mags,
                gainAbs: gainScale,
                scaleMid: midScale,
                last,
                xMin,
                xScale,
                padL,
                minAmp,
                maxAmp,
                rawMax
            };
        }

        // Column-inversion decimation: store [colX, firstAmp, minAmp, maxAmp, lastAmp] per occupied column.
        const maxCols = Math.ceil(pw) + 8;
        const cols = new Float64Array(maxCols * 5);
        let cOffset = 0;
        let minAmp = Infinity,
            maxAmp = -Infinity,
            rawMax = 0;
        let i = start;
        const dfXScale = df * xScale;
        const xOffset = -xMin * xScale;
        const invDf = 1 / df;
        const stepRatio = log ? 10 ** (1 / xScale) : 0;
        let prevCol = -2;
        let nextBin = 0;
        let reanchor = 0;

        while (i <= end) {
            const b0 = i;
            let b1, colX;
            if (log) {
                if (b0 === 0) {
                    b1 = 0;
                    colX = -Infinity;
                    prevCol = -2;
                } else {
                    const pos0 = Math.log10(b0 * df);
                    const rel0 = (pos0 - xMin) * xScale;
                    const col = Math.floor(rel0);
                    colX = padL + rel0;
                    if (col === prevCol + 1 && ++reanchor < 64) {
                        nextBin *= stepRatio;
                    } else {
                        nextBin = 10 ** (xMin + (col + 1) / xScale) * invDf;
                        reanchor = 0;
                    }
                    prevCol = col;
                    b1 = Math.floor(nextBin);
                    if (b1 < b0) b1 = b0;
                    if (b1 > end) b1 = end;
                    if (Math.abs(b1 + 1 - nextBin) <= 1e-8 || Math.abs(b1 - nextBin) <= 1e-8) {
                        while (b1 < end && Math.floor((Math.log10((b1 + 1) * df) - xMin) * xScale) === col) b1++;
                        while (b1 > b0 && Math.floor((Math.log10(b1 * df) - xMin) * xScale) > col) b1--;
                    }
                }
            } else {
                const rel0 = b0 * dfXScale + xOffset;
                const col = Math.floor(rel0);
                colX = padL + rel0;
                b1 = Math.floor((col + 1 - xOffset) / dfXScale);
                if (b1 < b0) b1 = b0;
                if (b1 > end) b1 = end;
                while (b1 < end && Math.floor((b1 + 1) * dfXScale + xOffset) === col) b1++;
                while (b1 > b0 && Math.floor(b1 * dfXScale + xOffset) > col) b1--;
            }

            let firstAmp, cMinAmp, cMaxAmp, lastAmp;
            if (b0 > 0 && b1 < last) {
                const m0 = mags[b0];
                let mn = m0,
                    mx = m0;
                for (let k = b0 + 1; k <= b1; k++) {
                    const m = mags[k];
                    if (m < mn) mn = m;
                    else if (m > mx) mx = m;
                }
                if (mx > rawMax) rawMax = mx;
                firstAmp = m0 * midScale;
                cMinAmp = mn * midScale;
                cMaxAmp = mx * midScale;
                lastAmp = mags[b1] * midScale;
            } else {
                const m0 = mags[b0];
                const a0 = m0 * (b0 === 0 || b0 === last ? gainScale : midScale);
                let mnA = a0,
                    mxA = a0,
                    mxR = m0;
                for (let k = b0 + 1; k <= b1; k++) {
                    const m = mags[k];
                    if (m > mxR) mxR = m;
                    const a = m * (k === last ? gainScale : midScale);
                    if (a < mnA) mnA = a;
                    else if (a > mxA) mxA = a;
                }
                if (mxR > rawMax) rawMax = mxR;
                firstAmp = a0;
                cMinAmp = mnA;
                cMaxAmp = mxA;
                lastAmp = b1 === b0 ? a0 : mags[b1] * (b1 === last ? gainScale : midScale);
            }

            if (cMinAmp < minAmp) minAmp = cMinAmp;
            if (cMaxAmp > maxAmp) maxAmp = cMaxAmp;
            if (cOffset + 5 <= cols.length) {
                cols[cOffset++] = colX;
                cols[cOffset++] = firstAmp;
                cols[cOffset++] = cMinAmp;
                cols[cOffset++] = cMaxAmp;
                cols[cOffset++] = lastAmp;
            }
            i = b1 + 1;
        }
        return {
            direct: false,
            empty: false,
            isPower,
            cols,
            colLen: cOffset,
            minAmp,
            maxAmp,
            rawMax
        };
    }

    function projectColumnSummary(summary, db, floorDb, yMax, ySpan, padT, ph) {
        if (!summary || summary.empty) return new Float64Array(0);
        const yScale = ph / ySpan;
        const isPower = !!summary.isPower;
        const dbScale = isPower ? 10 : 20;
        if (summary.direct) {
            const { start, end, df, log, mags, gainAbs, scaleMid, last, xMin, xScale, padL } = summary;
            const out = new Float64Array((end - start + 1) * 2);
            let o = 0;
            for (let i = start; i <= end; i++) {
                const f = i * df;
                const pos = log ? Math.log10(f) : f;
                const raw = mags[i] * (i === 0 || i === last ? gainAbs : scaleMid);
                const val = db
                    ? raw > 0
                        ? Math.max(floorDb, dbScale * Math.log10(raw))
                        : floorDb
                    : isPower
                      ? Math.sqrt(raw)
                      : raw;
                out[o++] = padL + (pos - xMin) * xScale;
                out[o++] = padT + (yMax - val) * yScale;
            }
            return out;
        }
        const { cols, colLen } = summary;
        const out = new Float64Array((colLen / 5) * 8);
        let o = 0;
        if (db) {
            const toY = (a) => padT + (yMax - (a > 0 ? Math.max(floorDb, dbScale * Math.log10(a)) : floorDb)) * yScale;
            for (let c = 0; c < colLen; c += 5) {
                const colX = cols[c];
                const a0 = cols[c + 1],
                    aMin = cols[c + 2],
                    aMax = cols[c + 3],
                    aLast = cols[c + 4];
                const firstY = toY(a0);
                const minY = aMax === a0 ? firstY : toY(aMax);
                const maxY = aMin === a0 ? firstY : aMin === aMax ? minY : toY(aMin);
                const lastY = aLast === a0 ? firstY : aLast === aMax ? minY : aLast === aMin ? maxY : toY(aLast);
                out[o++] = colX;
                out[o++] = firstY;
                if (minY !== firstY) {
                    out[o++] = colX;
                    out[o++] = minY;
                }
                if (maxY !== minY && maxY !== firstY) {
                    out[o++] = colX;
                    out[o++] = maxY;
                }
                if (lastY !== out[o - 1]) {
                    out[o++] = colX;
                    out[o++] = lastY;
                }
            }
        } else if (isPower) {
            const toY = (p) => padT + (yMax - Math.sqrt(p)) * yScale;
            for (let c = 0; c < colLen; c += 5) {
                const colX = cols[c];
                const p0 = cols[c + 1],
                    pMin = cols[c + 2],
                    pMax = cols[c + 3],
                    pLast = cols[c + 4];
                const firstY = toY(p0);
                const minY = pMax === p0 ? firstY : toY(pMax);
                const maxY = pMin === p0 ? firstY : pMin === pMax ? minY : toY(pMin);
                const lastY = pLast === p0 ? firstY : pLast === pMax ? minY : pLast === pMin ? maxY : toY(pLast);
                out[o++] = colX;
                out[o++] = firstY;
                if (minY !== firstY) {
                    out[o++] = colX;
                    out[o++] = minY;
                }
                if (maxY !== minY && maxY !== firstY) {
                    out[o++] = colX;
                    out[o++] = maxY;
                }
                if (lastY !== out[o - 1]) {
                    out[o++] = colX;
                    out[o++] = lastY;
                }
            }
        } else {
            for (let c = 0; c < colLen; c += 5) {
                const colX = cols[c];
                const firstY = padT + (yMax - cols[c + 1]) * yScale;
                const maxY = padT + (yMax - cols[c + 2]) * yScale;
                const minY = padT + (yMax - cols[c + 3]) * yScale;
                const lastY = padT + (yMax - cols[c + 4]) * yScale;
                out[o++] = colX;
                out[o++] = firstY;
                if (minY !== firstY) {
                    out[o++] = colX;
                    out[o++] = minY;
                }
                if (maxY !== minY && maxY !== firstY) {
                    out[o++] = colX;
                    out[o++] = maxY;
                }
                if (lastY !== out[o - 1]) {
                    out[o++] = colX;
                    out[o++] = lastY;
                }
            }
        }
        return out.subarray(0, o);
    }

    function decimateCurveCoords(
        start,
        end,
        df,
        log,
        mags,
        gain,
        rms,
        db,
        floorDb,
        xMin,
        xSpan,
        yMax,
        ySpan,
        padL,
        padT,
        pw,
        ph
    ) {
        const summary = summarizeCurveColumns(start, end, df, log, mags, gain, rms, xMin, xSpan, padL, pw);
        return projectColumnSummary(summary, db, floorDb, yMax, ySpan, padT, ph);
    }

    const detectPeaks = engine.detectPeaks;

    function detectPeaksFromPower(power, df, maxPeaks = 3, opts = null) {
        return detectPeaks(power, df, maxPeaks, { ...(opts || {}), isPower: true });
    }

    function createTraceAccumulator(clock = Date) {
        const entries = new Map();

        function reset(name) {
            if (name === undefined) entries.clear();
            else entries.delete(name);
        }

        function decayFactor(dtSec, decayDbPerSec, power = false) {
            if (!Number.isFinite(dtSec) || dtSec <= 0) return 1;
            const rate = Number.isFinite(decayDbPerSec) && decayDbPerSec > 0 ? decayDbPerSec : DEFAULT_DECAY_DB_PER_SEC;
            return 10 ** ((-rate * dtSec) / (power ? 10 : 20));
        }

        function decayEntry(entry, now, peakHoldMode, decayDbPerSec) {
            if (peakHoldMode !== "decay" || (!entry.peak && !entry.peakPower)) return false;
            const dt = (now - entry.peakUpdatedAt) / 1000;
            if (dt <= 0) return false;
            entry.peakUpdatedAt = now;
            let changed = false;
            if (entry.peakPower) {
                const factor = decayFactor(dt, decayDbPerSec, true);
                const peak = entry.peakPower;
                const floorArr = entry.avgPower;
                for (let i = 0; i < peak.length; i++) {
                    const floor = floorArr ? floorArr[i] : 0;
                    let next = Math.max(floor, peak[i] * factor);
                    if (next <= Math.max(floor * (1 + 2e-6), 1e-24)) next = floor;
                    if (next !== peak[i]) {
                        peak[i] = next;
                        changed = true;
                    }
                }
            } else if (entry.peak) {
                const factor = decayFactor(dt, decayDbPerSec, false);
                const peak = entry.peak;
                const floorArr = entry.lastDisplay;
                for (let i = 0; i < peak.length; i++) {
                    const floor = floorArr ? floorArr[i] : 0;
                    let next = Math.max(floor, peak[i] * factor);
                    if (next <= Math.max(floor * (1 + 1e-6), 1e-12)) next = floor;
                    if (next !== peak[i]) {
                        peak[i] = next;
                        changed = true;
                    }
                }
            }
            if (changed) entry.peakVersion++;
            return changed;
        }

        function decay(peakHoldMode, decayDbPerSec = DEFAULT_DECAY_DB_PER_SEC, targetName) {
            if (peakHoldMode !== "decay") return false;
            const now = clock.now();
            if (targetName !== undefined) {
                const entry = entries.get(targetName);
                return entry ? decayEntry(entry, now, peakHoldMode, decayDbPerSec) : false;
            }
            let changed = false;
            for (const entry of entries.values()) {
                if (decayEntry(entry, now, peakHoldMode, decayDbPerSec)) changed = true;
            }
            return changed;
        }

        function materializeAmplitude(power, cacheKey, versionKey, entry) {
            if (!power) return null;
            if (entry[cacheKey] && entry[cacheKey].length === power.length && entry[versionKey] === entry.powerVersion)
                return entry[cacheKey];
            const OutCtor = entry.isF32 ? Float32Array : Float64Array;
            let out = entry[cacheKey];
            if (!out || out.length !== power.length) out = entry[cacheKey] = new OutCtor(power.length);
            for (let i = 0; i < power.length; i++) out[i] = Math.sqrt(power[i]);
            entry[versionKey] = entry.powerVersion;
            return out;
        }

        function materializePeakAmplitude(entry) {
            const power = entry.peakPower;
            if (!power) return entry.peak;
            if (
                entry.peakDisplay &&
                entry.peakDisplay.length === power.length &&
                entry.peakDisplayVersion === entry.peakVersion
            )
                return entry.peakDisplay;
            const OutCtor = entry.isF32 ? Float32Array : Float64Array;
            let out = entry.peakDisplay;
            if (!out || out.length !== power.length) out = entry.peakDisplay = new OutCtor(power.length);
            for (let i = 0; i < power.length; i++) out[i] = Math.sqrt(power[i]);
            entry.peakDisplayVersion = entry.peakVersion;
            return out;
        }

        // Compare to the grid that actually owns the history, not just the
        // previous frame. Small sample-clock fluctuations must not clear Hold.
        function align(entry, df, len) {
            const ratio = df / entry.df;
            if (Math.abs(ratio - 1) * (len - 1) <= 0.5) return true;
            if (!Number.isFinite(ratio) || Math.abs(ratio - 1) > 0.01) return false;
            // Preserve narrow held peaks when several old bins map to one bin.
            if (entry.peak) {
                const oldPeak = entry.peak;
                const PeakCtor = entry.isF32 ? Float32Array : Float64Array;
                const peak = new PeakCtor(len);
                const invRatio = 1 / ratio;
                for (let i = 0; i < len; i++) {
                    const j = Math.round(i * invRatio);
                    if (j < len && oldPeak[i] > peak[j]) peak[j] = oldPeak[i];
                }
                entry.peak = peak;
                entry.peakVersion++;
            }
            if (entry.peakPower) {
                const oldPeak = entry.peakPower;
                const peak = new Float64Array(len);
                const invRatio = 1 / ratio;
                for (let i = 0; i < len; i++) {
                    const j = Math.round(i * invRatio);
                    if (j < len && oldPeak[i] > peak[j]) peak[j] = oldPeak[i];
                }
                entry.peakPower = peak;
                entry.peakVersion++;
            }
            if (entry.avgPower) {
                const power = entry.avgPower;
                const next = new Float64Array(len);
                const maxLo = len - 1;
                for (let i = 0; i < len; i++) {
                    const pos = i * ratio;
                    const lo = Math.floor(pos);
                    if (lo >= maxLo) next[i] = lo === maxLo ? power[lo] : 0;
                    else next[i] = power[lo] + (power[lo + 1] - power[lo]) * (pos - lo);
                }
                entry.avgPower = next;
                entry.powerVersion++;
            }
            entry.df = df;
            return true;
        }

        function update(seriesList, config = {}) {
            const averageCount = AVERAGE_COUNTS.includes(config.averageCount) ? config.averageCount : 1;
            const peakHoldMode = PEAK_HOLD_MODES.includes(config.peakHoldMode) ? config.peakHoldMode : "off";
            if (averageCount === 1 && peakHoldMode === "off") {
                entries.clear();
                return seriesList.map((s) =>
                    s?.status === "ok"
                        ? {
                              ...s,
                              displayMagnitudes: s.magnitudes,
                              displayPower: null,
                              peakHoldMagnitudes: null,
                              peakHoldPower: null,
                              peakHoldVersion: 0
                          }
                        : s
                );
            }
            const decayDbPerSec = config.decayDbPerSec ?? DEFAULT_DECAY_DB_PER_SEC;
            const focusedName = config.focusedName;
            const now = clock.now();
            const seen = new Set();

            const out = seriesList.map((s) => {
                if (!s || s.status !== "ok" || !s.magnitudes) return s;
                seen.add(s.name);
                const len = s.magnitudes.length;
                const isF32 = s.magnitudes instanceof Float32Array;
                const OutCtor = isF32 ? Float32Array : Float64Array;
                const isWelch = s.welchSegments > 1;
                const key = [
                    s.fftSize,
                    s.window,
                    s.removeDc,
                    config.sourceMode || "viewport",
                    len,
                    isF32 ? "f32" : "f64",
                    isWelch ? "w" + s.welchSegments : "1"
                ].join("|");
                const range = s.analysisRange;
                let entry = entries.get(s.name);
                if (
                    !entry ||
                    entry.key !== key ||
                    !align(entry, s.df, len) ||
                    (range &&
                        entry.range &&
                        (range.max < entry.range.max || (config.inspect && range.min > entry.range.max)))
                ) {
                    entry = {
                        key,
                        isF32,
                        df: s.df,
                        range: null,
                        sampleCount: 0,
                        avgPower: null,
                        display: null,
                        displayVersion: -1,
                        powerVersion: 0,
                        peak: null,
                        peakPower: null,
                        peakDisplay: null,
                        peakDisplayVersion: -1,
                        peakVersion: 0,
                        lastDisplay: null,
                        count: 0,
                        updatedAt: now,
                        peakUpdatedAt: now
                    };
                    entries.set(s.name, entry);
                }
                const duplicate =
                    (entry.lastDisplay || entry.avgPower) &&
                    (config.replay ||
                        (range &&
                            entry.range &&
                            range.min === entry.range.min &&
                            range.max === entry.range.max &&
                            s.sampleCount === entry.sampleCount));
                if (!duplicate) {
                    entry.updatedAt = now;
                    entry.range = range;
                    entry.sampleCount = s.sampleCount;
                }

                if (averageCount > 1 && !isWelch) {
                    if (entry.peak && !entry.peakPower) {
                        const pp = new Float64Array(len);
                        for (let i = 0; i < len; i++) pp[i] = entry.peak[i] * entry.peak[i];
                        entry.peakPower = pp;
                        entry.peak = null;
                    }
                    if (!duplicate || !entry.avgPower) {
                        entry.avgPower ??= new Float64Array(len);
                        entry.count++;
                        const mags = s.magnitudes;
                        const avgPower = entry.avgPower;
                        if (entry.count === 1) {
                            for (let i = 0; i < len; i++) {
                                const m = mags[i];
                                avgPower[i] = m * m;
                            }
                        } else {
                            const effectiveN = Math.min(entry.count, averageCount);
                            const alpha = 2 / (effectiveN + 1);
                            const oneMinusAlpha = 1 - alpha;
                            for (let i = 0; i < len; i++) {
                                const m = mags[i];
                                avgPower[i] = avgPower[i] * oneMinusAlpha + alpha * m * m;
                            }
                        }
                        entry.powerVersion++;
                    }
                    entry.lastDisplay = null;

                    if (peakHoldMode !== "off") {
                        const avgPower = entry.avgPower;
                        if (!entry.peakPower || entry.peakPower.length !== len) {
                            entry.peakPower = new Float64Array(avgPower);
                            entry.peakUpdatedAt = now;
                            entry.peakVersion++;
                        } else if (!duplicate) {
                            const peakDt = Math.max(0, (now - entry.peakUpdatedAt) / 1000);
                            entry.peakUpdatedAt = now;
                            const peak = entry.peakPower;
                            if (peakHoldMode === "decay") {
                                const factor = decayFactor(peakDt, decayDbPerSec, true);
                                for (let i = 0; i < len; i++) {
                                    const decayed = peak[i] * factor;
                                    const p = avgPower[i];
                                    peak[i] = decayed > p ? decayed : p;
                                }
                            } else {
                                for (let i = 0; i < len; i++) {
                                    const p = avgPower[i];
                                    if (p > peak[i]) peak[i] = p;
                                }
                            }
                            entry.peakVersion++;
                        } else if (peakHoldMode === "decay") {
                            decayEntry(entry, now, peakHoldMode, decayDbPerSec);
                        }
                    } else {
                        entry.peakPower = null;
                        entry.peak = null;
                    }

                    const capturedPowerVersion = entry.powerVersion;
                    const peakOpts = {
                        window: s.window,
                        zeroPadRatio: s.sampleCount > 0 && s.fftSize > s.sampleCount ? s.fftSize / s.sampleCount : 1
                    };
                    const eagerPeaks =
                        focusedName === undefined || s.name === focusedName
                            ? detectPeaksFromPower(entry.avgPower, s.df, 3, peakOpts)
                            : null;
                    let cachedPeaks = eagerPeaks;
                    const item = {
                        ...s,
                        displayPower: entry.avgPower,
                        powerVersion: capturedPowerVersion,
                        peakHoldPower: peakHoldMode !== "off" ? entry.peakPower : null
                    };
                    Object.defineProperties(item, {
                        displayMagnitudes: {
                            enumerable: true,
                            configurable: true,
                            get: () => materializeAmplitude(entry.avgPower, "display", "displayVersion", entry)
                        },
                        peakHoldMagnitudes: {
                            enumerable: true,
                            configurable: true,
                            get: () => (peakHoldMode !== "off" ? materializePeakAmplitude(entry) : null)
                        },
                        peakHoldVersion: {
                            enumerable: true,
                            configurable: true,
                            get: () => entry.peakVersion
                        },
                        peaks: {
                            enumerable: true,
                            configurable: true,
                            get: () => {
                                if (!cachedPeaks) {
                                    cachedPeaks =
                                        entry.avgPower && entry.powerVersion === capturedPowerVersion
                                            ? detectPeaksFromPower(entry.avgPower, s.df, 3, peakOpts)
                                            : s.peaks;
                                }
                                return cachedPeaks;
                            }
                        }
                    });
                    return item;
                }

                if (entry.peakPower && !entry.peak) {
                    const pk = new OutCtor(len);
                    for (let i = 0; i < len; i++) pk[i] = Math.sqrt(entry.peakPower[i]);
                    entry.peak = pk;
                    entry.peakPower = null;
                }
                entry.count = 0;
                entry.avgPower = null;
                const displayMagnitudes = s.magnitudes;
                entry.lastDisplay = displayMagnitudes;

                if (peakHoldMode !== "off") {
                    if (!entry.peak || entry.peak.length !== len) {
                        entry.peak = new OutCtor(displayMagnitudes);
                        entry.peakUpdatedAt = now;
                        entry.peakVersion++;
                    } else if (!duplicate) {
                        const peakDt = Math.max(0, (now - entry.peakUpdatedAt) / 1000);
                        entry.peakUpdatedAt = now;
                        const peak = entry.peak;
                        if (peakHoldMode === "decay") {
                            const factor = decayFactor(peakDt, decayDbPerSec, false);
                            for (let i = 0; i < len; i++) {
                                const decayed = peak[i] * factor;
                                const d = displayMagnitudes[i];
                                peak[i] = decayed > d ? decayed : d;
                            }
                        } else {
                            for (let i = 0; i < len; i++) {
                                const d = displayMagnitudes[i];
                                if (d > peak[i]) peak[i] = d;
                            }
                        }
                        entry.peakVersion++;
                    } else if (peakHoldMode === "decay") {
                        decayEntry(entry, now, peakHoldMode, decayDbPerSec);
                    }
                } else {
                    entry.peak = null;
                    entry.peakPower = null;
                }

                const item = {
                    ...s,
                    displayMagnitudes,
                    displayPower: null,
                    peakHoldMagnitudes: peakHoldMode !== "off" ? entry.peak : null,
                    peakHoldPower: null
                };
                Object.defineProperty(item, "peakHoldVersion", {
                    enumerable: true,
                    configurable: true,
                    get: () => entry.peakVersion
                });
                return item;
            });

            for (const name of [...entries.keys()]) {
                if (!seen.has(name)) entries.delete(name);
            }
            return out;
        }

        function clearHold() {
            for (const entry of entries.values()) {
                entry.peak = null;
                entry.peakPower = null;
                entry.peakDisplay = null;
                entry.peakVersion++;
            }
        }

        return { update, decay, reset, clearHold };
    }

    function snapBin(series, rawFreqHz, xRange, plotWidth, log, snapPx = 8, precomputedMax) {
        const power = series?.displayPower;
        const mags = power || series?.displayMagnitudes || series?.magnitudes;
        if (!mags || !mags.length || !series.df || !xRange || !plotWidth) return null;
        const isPower = !!power;
        const minBin = log ? 1 : 0;
        const maxBin = mags.length - 1;
        const nearest = Math.max(minBin, Math.min(maxBin, Math.round(rawFreqHz / series.df)));
        if (snapPx <= 0) return { bin: nearest, freqHz: nearest * series.df, snapped: false };
        const xSpan = xRange.max - xRange.min || 1;
        const project = log ? Math.log10 : (v) => v;
        const inverse = log ? (v) => 10 ** v : (v) => v;
        const cursorPos = project(rawFreqHz);
        const deltaPos = (snapPx / plotWidth) * xSpan;
        const loFreq = inverse(Math.max(xRange.min, cursorPos - deltaPos));
        const hiFreq = inverse(Math.min(xRange.max, cursorPos + deltaPos));
        const loBin = Math.max(minBin, Math.ceil(loFreq / series.df));
        const hiBin = Math.min(maxBin, Math.floor(hiFreq / series.df));
        if (loBin > hiBin) return { bin: nearest, freqHz: nearest * series.df, snapped: false };
        let globalMax = Number.isFinite(precomputedMax) ? precomputedMax : 0;
        if (!Number.isFinite(precomputedMax)) {
            for (let i = minBin; i <= maxBin; i++) {
                if (mags[i] > globalMax) globalMax = mags[i];
            }
        }
        const minPeak = isPower ? Math.max(1e-24, globalMax * 1e-8) : Math.max(1e-12, globalMax * 1e-4);
        let best = nearest;
        let bestVal = mags[nearest];
        for (let b = loBin; b <= hiBin; b++) {
            const v = mags[b];
            if (v > bestVal) {
                bestVal = v;
                best = b;
            }
        }
        const isLocalPeak =
            best > 0 &&
            bestVal >= minPeak &&
            (best === minBin || bestVal >= mags[best - 1]) &&
            (best === maxBin || bestVal >= mags[best + 1]);
        const pos = project(best * series.df);
        const ratioGate = isPower ? 1.44 : 1.2;
        const snapped =
            isLocalPeak &&
            bestVal > Math.max(minPeak, mags[nearest] * ratioGate) &&
            pos >= xRange.min &&
            pos <= xRange.max &&
            Math.abs(pos - cursorPos) <= deltaPos;
        const chosen = snapped ? best : nearest;
        return { bin: chosen, freqHz: chosen * series.df, snapped };
    }

    function markerBin(series, freqHz, log) {
        const first = log ? 1 : 0;
        if (freqHz < first * series.df * (1 - 1e-12) || freqHz > series.nyquistHz * (1 + 1e-12)) return null;
        return Math.max(first, Math.min(series.magnitudes.length - 1, Math.round(freqHz / series.df)));
    }

    function nearestMarkerIndex(markers, freqHz, log) {
        if (!Array.isArray(markers) || !markers.length) return -1;
        const useLog = !!log && freqHz > 0;
        const targetPos = useLog ? Math.log10(freqHz) : freqHz;
        let best = 0;
        let bestDist = Infinity;
        for (let i = 0; i < markers.length; i++) {
            const mFreq = markers[i]?.freqHz;
            if (!Number.isFinite(mFreq)) continue;
            const dist = useLog && mFreq > 0 ? Math.abs(Math.log10(mFreq) - targetPos) : Math.abs(mFreq - freqHz);
            if (dist < bestDist) {
                bestDist = dist;
                best = i;
            }
        }
        return best;
    }

    function createViewHistory(limit = 20) {
        const stack = [];
        let lastWheelAt = -Infinity;

        function sameRange(a, b) {
            if (!a && !b) return true;
            if (!a || !b) return false;
            return a.min === b.min && a.max === b.max;
        }

        function sameView(a, b) {
            return !!a && !!b && a.autoY === b.autoY && sameRange(a.viewX, b.viewX) && sameRange(a.viewY, b.viewY);
        }

        function clone(view) {
            return {
                viewX: view.viewX ? { min: view.viewX.min, max: view.viewX.max } : null,
                viewY: view.viewY ? { min: view.viewY.min, max: view.viewY.max } : null,
                autoY: !!view.autoY
            };
        }

        function push(view) {
            const snap = clone(view);
            if (stack.length && sameView(stack[stack.length - 1], snap)) return false;
            stack.push(snap);
            if (stack.length > limit) stack.shift();
            lastWheelAt = -Infinity;
            return true;
        }

        function pushWheel(view, now, coalesceMs = 400) {
            if (now - lastWheelAt <= coalesceMs) {
                lastWheelAt = now;
                return false;
            }
            const pushed = push(view);
            lastWheelAt = now;
            return pushed;
        }

        function pop() {
            lastWheelAt = -Infinity;
            return stack.pop() || null;
        }

        function clear() {
            stack.length = 0;
            lastWheelAt = -Infinity;
        }

        return { push, pushWheel, pop, clear, size: () => stack.length };
    }

    function computeMarkerDelta(m1, m2) {
        if (!m1 || !m2) return null;
        const df = m2.freqHz - m1.freqHz;
        const absDf = Math.abs(df);
        const periodSec = absDf > 0 ? 1 / absDf : null;
        const ratio = m1.freqHz > 0 && m2.freqHz > 0 ? m2.freqHz / m1.freqHz : null;
        const dDb = Number.isFinite(m1.db) && Number.isFinite(m2.db) ? m2.db - m1.db : null;
        const dAmp =
            Number.isFinite(m1.amplitude) && Number.isFinite(m2.amplitude) ? m2.amplitude - m1.amplitude : null;
        return { df, absDf, periodSec, ratio, dDb, dAmp };
    }

    function computeHarmonics(baseHz, nyquistHz, maxOrder = 5) {
        if (!Number.isFinite(baseHz) || baseHz <= 0 || !Number.isFinite(nyquistHz) || nyquistHz <= 0) return [];
        const list = [];
        for (let order = 2; order <= maxOrder; order++) {
            const freqHz = order * baseHz;
            if (freqHz > nyquistHz * (1 + 1e-9)) break;
            list.push({ order, freqHz });
        }
        return list;
    }

    function formatMarkerReport(focused, displayName, evaluated, yMode) {
        if (!focused) return "";
        const lines = [];
        const rbw = focused.sampleCount > 0 ? focused.sampleRateHz / focused.sampleCount : focused.df;
        const enbw = windowEnbw(focused.window);
        const meta = [
            displayName || focused.name,
            "f_s " + formatFrequency(focused.sampleRateHz),
            "Δf " + formatFrequency(focused.df)
        ];
        if (focused.welchSegments > 1) meta.push("Welch " + focused.welchSegments + "×");
        else if (focused.sampleCount < focused.fftSize) meta.push("RBW " + formatFrequency(rbw));
        if (enbw !== null) meta.push("ENBW " + enbw.toFixed(2) + " bins");
        meta.push(focused.sampleCount + "/" + focused.fftSize);
        lines.push(meta.join(" · "));
        const peaks = (focused.peaks || []).slice(0, 3);
        if (peaks.length) {
            lines.push(peaks.map((p, i) => "P" + (i + 1) + " " + formatFrequency(p.freqHz)).join(" · "));
        }
        if (Array.isArray(evaluated) && evaluated.length) {
            const logY = isLogYMode(yMode);
            const fmtVal = (ev) => (ev.bin === null ? "—" : formatAmplitude(logY ? ev.db : ev.amplitude, yMode));
            for (let i = 0; i < evaluated.length; i++) {
                const ev = evaluated[i];
                lines.push("M" + (i + 1) + " " + formatFrequency(ev.freqHz) + " · " + fmtVal(ev));
            }
            if (evaluated.length === 2) {
                const delta = computeMarkerDelta(evaluated[0], evaluated[1]);
                const parts = ["Δf " + (delta.df > 0 ? "+" : "") + formatFrequency(delta.df)];
                if (delta.periodSec !== null) parts.push("(" + formatPeriod(delta.periodSec) + ")");
                if (delta.ratio !== null && delta.ratio > 0) parts.push(scalar(delta.ratio) + "×");
                if (logY && delta.dDb !== null) parts.push("Δ " + formatDeltaDb(delta.dDb));
                else if (delta.dAmp !== null) parts.push("Δ " + (delta.dAmp > 0 ? "+" : "") + scalar(delta.dAmp));
                lines.push(parts.join(" · "));
            }
        }
        return lines.join("\n");
    }

    return {
        PEAK_HOLD_MODES,
        AVERAGE_COUNTS,
        DEFAULT_DECAY_DB_PER_SEC,
        WINDOW_ENBW,
        windowEnbw,
        isLogYMode,
        carrierReference,
        yModeTransform,
        scalar,
        formatFrequency,
        formatPeriod,
        formatAmplitude,
        formatDeltaDb,
        niceStep,
        linearTicks,
        dbTicks,
        snapDbAutoRange,
        logTicks,
        decimateSpectrum,
        summarizeCurveColumns,
        projectColumnSummary,
        decimateCurveCoords,
        detectPeaks,
        detectPeaksFromPower,
        createTraceAccumulator,
        snapBin,
        markerBin,
        nearestMarkerIndex,
        createViewHistory,
        computeMarkerDelta,
        computeHarmonics,
        formatMarkerReport
    };
});
