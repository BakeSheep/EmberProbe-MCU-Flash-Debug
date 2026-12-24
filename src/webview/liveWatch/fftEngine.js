"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeFftEngine = factory();
})(globalThis, function () {
    const FFT_SIZES = Object.freeze(["auto", 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536]);
    const WINDOWS = Object.freeze(["hann", "hamming", "blackman", "flattop", "rect"]);
    const SOURCE_MODES = Object.freeze(["viewport", "latest"]);
    const MAX_FFT_SERIES = 8,
        MAX_FFT_POINTS = 65536,
        MIN_FFT_SAMPLES = 16,
        DB_FLOOR = -120;

    function isScalarFftItem(item) {
        return !!(
            item &&
            !item.isComposite &&
            !item.isPointer &&
            /^(?:[ui](?:8|16|32|64)|f(?:32|64))$/.test(item.type)
        );
    }

    function invalid(field) {
        throw Object.assign(new Error("Invalid FFT " + field), { code: "CHART_FFT_INVALID" });
    }

    function normalizeFftOptions(raw = {}) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid("options");
        const {
            fftSize = "auto",
            window = "hann",
            removeDc = true,
            sourceMode = "viewport",
            maxPoints = MAX_FFT_POINTS
        } = raw;
        if (!FFT_SIZES.includes(fftSize)) invalid("size");
        if (!WINDOWS.includes(window)) invalid("window");
        if (typeof removeDc !== "boolean") invalid("removeDc");
        if (!SOURCE_MODES.includes(sourceMode)) invalid("sourceMode");
        if (!Number.isInteger(maxPoints) || maxPoints < 1 || maxPoints > MAX_FFT_POINTS) invalid("maxPoints");
        return { fftSize, window, removeDc, sourceMode, maxPoints };
    }

    function validateFftRange(range, sourceMode) {
        if (range == null && sourceMode === "latest") return;
        if (!Number.isFinite(range?.min) || !Number.isFinite(range?.max) || range.min > range.max) invalid("range");
    }

    function toDb(amplitude, floorDb = DB_FLOOR) {
        const floor = Number.isFinite(floorDb) ? floorDb : DB_FLOOR;
        return Number.isFinite(amplitude) && amplitude > 0 ? Math.max(floor, 20 * Math.log10(amplitude)) : floor;
    }

    function scaleAmplitude(amplitude, gain, rms = false, isEdgeBin = false) {
        if (!gain || !Number.isFinite(gain)) return 0;
        return (amplitude * Math.abs(gain)) / (rms && !isEdgeBin ? Math.SQRT2 : 1);
    }

    function valid(raw, i) {
        return raw.present?.[i] !== 0 && Number.isFinite(raw.times[i]) && Number.isFinite(raw.values[i]);
    }

    // Preserve integer differences before any floating-point arithmetic. Floating channels can also carry text.
    function rebase(raw) {
        const { values, texts } = raw;
        if (!texts?.length && !values.some((v) => Number.isInteger(v) && !Number.isSafeInteger(v))) return values;
        const exact = new Map(texts);
        const result = new Float64Array(values);
        let base;
        for (let i = 0; i < values.length; i++) {
            if (!valid(raw, i)) continue;
            // History omits text when the original decimal equals String(value), even for unsafe integers.
            const text = exact.get(i) ?? String(values[i]);
            const value = /^-?\d+$/.test(text)
                ? BigInt(text)
                : Number.isSafeInteger(values[i])
                  ? BigInt(values[i])
                  : null;
            if (value === null) return values;
            base ??= value;
            result[i] = Number(value - base);
        }
        return result;
    }

    function percentile(sorted, p) {
        const index = (sorted.length - 1) * p;
        const lo = Math.floor(index);
        return sorted[lo] + (sorted[Math.ceil(index)] - sorted[lo]) * (index - lo);
    }

    function selectSegment(raw) {
        const { times } = raw;
        const gaps = new Set(raw.gaps);
        const steps = [];
        for (let i = 1; i < times.length; i++) {
            if (valid(raw, i - 1) && valid(raw, i) && !gaps.has(i) && times[i] > times[i - 1])
                steps.push(times[i] - times[i - 1]);
        }
        steps.sort((a, b) => a - b);
        const dt = steps.length ? percentile(steps, 0.5) : 0;
        const threshold = dt < 0.5 ? 3 * dt : Math.max(3 * dt, dt + 5);
        let start = 0,
            best = 0,
            length = 0,
            runs = 0;
        for (let i = 0; i <= times.length; i++) {
            const missing = i === times.length || !valid(raw, i);
            if (
                !missing &&
                (i === start || (!gaps.has(i) && times[i] > times[i - 1] && times[i] - times[i - 1] <= threshold))
            )
                continue;
            const count = i - start;
            if (count > 0) {
                runs++;
                if (count >= MIN_FFT_SAMPLES || count >= length) {
                    best = start;
                    length = count;
                }
            }
            start = missing ? i + 1 : i;
        }
        return { start: best, length, gapCount: Math.max(0, runs - 1) };
    }

    function prepareSignal(times, values, start, length) {
        const end = start + length - 1;
        const steps = new Float64Array(length - 1);
        for (let i = start; i < end; i++) steps[i - start] = times[i + 1] - times[i];
        steps.sort();
        const dt = percentile(steps, 0.5);
        const jitterRatio = (percentile(steps, 0.95) - percentile(steps, 0.05)) / dt;
        const timing = {
            sampleRateHz: 1000 / dt,
            jitterRatio,
            highJitter: jitterRatio > 0.5,
            resampled: jitterRatio > 0.02
        };
        if (!timing.resampled) return { signal: values.slice(start, end + 1), timeAt: (i) => times[start + i], timing };

        // Anchor the grid at the newest sample, including when the grid exceeds the point budget.
        const rawCount = 1 + Math.floor((times[end] - times[start]) / dt);
        const resampledTruncated = rawCount > MAX_FFT_POINTS;
        const count = Math.min(MAX_FFT_POINTS, rawCount);
        const timeAt = (i) => times[end] - (count - 1 - i) * dt;
        const signal = new Float64Array(count);
        let left = start;
        for (let i = 0; i < count; i++) {
            const t = timeAt(i);
            while (left + 1 < end && times[left + 1] < t) left++;
            const f = (t - times[left]) / (times[left + 1] - times[left]);
            signal[i] = values[left] + f * (values[left + 1] - values[left]);
        }
        return { signal, timeAt, timing, resampledTruncated };
    }

    function weight(window, n, length) {
        if (window === "rect") return 1;
        const a = (2 * Math.PI * n) / length;
        const c = Math.cos(a);
        if (window === "hann") return 0.5 * (1 - c);
        if (window === "hamming") return 0.54 - 0.46 * c;
        if (window === "blackman") return 0.42 - 0.5 * c + 0.08 * Math.cos(2 * a);
        return (
            0.21557895 -
            0.41663158 * c +
            0.277263158 * Math.cos(2 * a) -
            0.083578947 * Math.cos(3 * a) +
            0.006947368 * Math.cos(4 * a)
        );
    }

    function transform(re, im) {
        const size = re.length;
        // Bit reversal followed by radix-2 butterflies.
        for (let i = 1, j = 0; i < size; i++) {
            let bit = size >> 1;
            for (; j & bit; bit >>= 1) j ^= bit;
            j ^= bit;
            if (i < j) [re[i], re[j]] = [re[j], re[i]];
        }
        for (let span = 2; span <= size; span *= 2) {
            for (let k = 0; k < span / 2; k++) {
                const angle = (-2 * Math.PI * k) / span;
                const c = Math.cos(angle),
                    s = Math.sin(angle);
                for (let i = k; i < size; i += span) {
                    const j = i + span / 2;
                    const x = c * re[j] - s * im[j],
                        y = s * re[j] + c * im[j];
                    re[j] = re[i] - x;
                    im[j] = im[i] - y;
                    re[i] += x;
                    im[i] += y;
                }
            }
        }
    }

    function spectrum(signal, size, window, removeDc) {
        const re = new Float64Array(size),
            im = new Float64Array(size);
        const mean = removeDc ? signal.reduce((sum, v) => sum + v, 0) / signal.length : 0;
        let sum = 0;
        for (let i = 0; i < signal.length; i++) {
            const w = weight(window, i, signal.length);
            sum += w;
            re[i] = (signal[i] - mean) * w;
        }
        transform(re, im);
        const magnitudes = new Float64Array(size / 2 + 1);
        for (let i = 0; i < magnitudes.length; i++) {
            const scale = i === 0 || i === size / 2 ? 1 : 2;
            magnitudes[i] = (scale * Math.hypot(re[i], im[i])) / sum;
        }
        return magnitudes;
    }

    function detectPeaks(magnitudes, df) {
        const candidates = [];
        for (let bin = 1; bin < magnitudes.length; bin++) {
            const amplitude = magnitudes[bin];
            if (
                amplitude > 0 &&
                (bin === 1 || amplitude > magnitudes[bin - 1]) &&
                amplitude >= (magnitudes[bin + 1] ?? 0)
            )
                candidates.push({ bin, freqHz: bin * df, amplitude });
        }
        candidates.sort((a, b) => b.amplitude - a.amplitude);
        const peaks = [];
        for (const peak of candidates) {
            if (peaks.every((p) => Math.abs(p.bin - peak.bin) >= 2)) peaks.push(peak);
            if (peaks.length === 3) break;
        }
        return peaks;
    }

    function computeSeriesFft(raw, options) {
        const opts = normalizeFftOptions(options);
        const { window, removeDc } = opts;
        const { name, item, source, truncated = false, times } = raw;
        const meta = { name, item, source, truncated, window, removeDc };
        if (!isScalarFftItem(item)) return { ...meta, status: "unsupportedType" };
        if (!times?.length) return { ...meta, status: "noData" };
        const values = rebase(raw);
        const { start, length, gapCount } = selectSegment(raw);
        const insufficient = {
            ...meta,
            status: "insufficientSamples",
            gapCount,
            sampleCount: length,
            analysisRange: length ? { min: times[start], max: times[start + length - 1] } : null
        };
        if (length < MIN_FFT_SAMPLES) return insufficient;
        const { signal, timeAt, timing, resampledTruncated = false } = prepareSignal(times, values, start, length);
        if (signal.length < MIN_FFT_SAMPLES)
            return {
                ...insufficient,
                sampleCount: signal.length,
                analysisRange: { min: timeAt(0), max: timeAt(signal.length - 1) }
            };
        const fftSize =
            opts.fftSize === "auto"
                ? 2 ** Math.floor(Math.log2(Math.min(signal.length, MAX_FFT_POINTS)))
                : opts.fftSize;
        const active = signal.slice(-fftSize);
        const magnitudes = spectrum(active, fftSize, window, removeDc);
        const df = timing.sampleRateHz / fftSize;
        return {
            ...meta,
            truncated: Boolean(raw.truncated || resampledTruncated),
            status: "ok",
            magnitudes,
            fftSize,
            sampleCount: active.length,
            zeroPadded: active.length < fftSize,
            ...timing,
            df,
            nyquistHz: timing.sampleRateHz / 2,
            analysisRange: { min: timeAt(signal.length - active.length), max: timeAt(signal.length - 1) },
            gapCount,
            peaks: detectPeaks(magnitudes, df)
        };
    }

    return {
        FFT_SIZES,
        WINDOWS,
        SOURCE_MODES,
        MAX_FFT_SERIES,
        MAX_FFT_POINTS,
        MIN_FFT_SAMPLES,
        DB_FLOOR,
        isScalarFftItem,
        normalizeFftOptions,
        validateFftRange,
        toDb,
        scaleAmplitude,
        computeSeriesFft
    };
});
