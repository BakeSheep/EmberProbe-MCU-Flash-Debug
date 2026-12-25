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
        LIVE_HOLD_MS = 500,
        AUTO_MAX_SIZE = 16384,
        DB_FLOOR = -120,
        WINDOW_CACHE_MAX = 16,
        DIRECT_VALUE_TYPES = new Set(["u8", "i8", "u16", "i16", "u32", "i32", "f32", "f64"]);

    // Superpose the constant offset after transforming the exact integer differences.
    // At native bins the periodic window has only these cosine terms. Adding the
    // offset before the FFT would round away a small AC component on a large u64.
    const offsetWeights = {
        rect: [1],
        hann: [0.5, -0.25],
        hamming: [0.54, -0.23],
        blackman: [0.42, -0.25, 0.04],
        flattop: [0.21557895, -0.20831579, 0.138631579, -0.0417894735, 0.003473684]
    };

    const fftPlans = new Map();
    const windowCache = new Map();
    let windowScratch = new Float64Array(0);
    let lastNonPow2Key = "";
    let lastNonPow2Entry = null;
    let stepsScratch = new Float64Array(0);
    const cadenceScratch = new Float64Array(63);
    const shortCadence = cadenceScratch.subarray(0, MIN_FFT_SAMPLES - 1);
    let tickCounts;
    let rebaseScratch = new Float64Array(0);
    let resampleScratch = new Float64Array(0);

    function ensureScratch(current, needed) {
        if (current.length >= needed) return current;
        let cap = Math.max(64, current.length);
        while (cap < needed) cap <<= 1;
        return new Float64Array(Math.min(MAX_FFT_POINTS, Math.max(needed, cap)));
    }

    // Real-to-complex plan for an N-point real FFT using an M = N/2 complex mixed-radix-8/4 FFT.
    // cos/sin hold W_N^k for k in [0, N/2) (used by unpack, windows, and Dirichlet offset), while
    // stages pack contiguous [c1, s1, c2, s2, c3, s3] twiddles per Radix-4 stage for L1 locality.
    function getPlan(size) {
        let plan = fftPlans.get(size);
        if (plan) return plan;
        const m = size >> 1;
        const bits = Math.round(Math.log2(m));
        const rev = new Uint32Array(m);
        for (let i = 1; i < m; i++) rev[i] = (rev[i >> 1] >> 1) | ((i & 1) << (bits - 1));
        const q = size >> 2;
        const oct = size >> 3;
        const half = size >> 1;
        const cos = new Float64Array(half);
        const sin = new Float64Array(half);
        const step = (2 * Math.PI) / size;
        cos[0] = 1;
        sin[0] = 0;
        for (let k = 1; k <= oct; k++) {
            const angle = step * k;
            const c = Math.cos(angle);
            const s = Math.sin(angle);
            cos[k] = c;
            sin[k] = -s;
            cos[q - k] = s;
            sin[q - k] = -c;
        }
        if (q > 0) {
            cos[q] = 0;
            sin[q] = -1;
        }
        for (let k = 1; k < q; k++) {
            cos[q + k] = sin[k];
            sin[q + k] = -cos[k];
        }
        const stages = [];
        for (let span = bits & 1 ? 32 : 16; span <= m; span <<= 2) {
            const sq = span >> 2;
            const stride = size / span;
            const tw = new Float64Array((sq - 1) * 6);
            for (let k = 1, ti = 0, tw1 = stride; k < sq; k++, ti += 6, tw1 += stride) {
                const tw2 = tw1 << 1;
                const tw3 = tw2 + tw1;
                tw[ti] = cos[tw1];
                tw[ti + 1] = sin[tw1];
                tw[ti + 2] = cos[tw2];
                tw[ti + 3] = sin[tw2];
                if (tw3 < half) {
                    tw[ti + 4] = cos[tw3];
                    tw[ti + 5] = sin[tw3];
                } else {
                    const idx3 = tw3 - half;
                    tw[ti + 4] = -cos[idx3];
                    tw[ti + 5] = -sin[idx3];
                }
            }
            stages.push(tw);
        }
        plan = {
            rev,
            cos,
            sin,
            stages,
            bits,
            re: new Float64Array(m),
            im: new Float64Array(m)
        };
        fftPlans.set(size, plan);
        return plan;
    }

    function weight(window, c) {
        if (window === "hann") return 0.5 * (1 - c);
        if (window === "hamming") return 0.54 - 0.46 * c;
        const c2 = 2 * c * c - 1;
        if (window === "blackman") return 0.42 - 0.5 * c + 0.08 * c2;
        const c3 = 4 * c * c * c - 3 * c;
        const c4 = 2 * c2 * c2 - 1;
        return 0.21557895 - 0.41663158 * c + 0.277263158 * c2 - 0.083578947 * c3 + 0.006947368 * c4;
    }

    function fillWindowWeights(weights, window, len) {
        weights[0] = weight(window, 1);
        const mid = len >> 1;
        const existingPlan = fftPlans.get(len);
        if (existingPlan) {
            const pCos = existingPlan.cos;
            for (let i = 1; i < mid; i++) {
                const w = weight(window, pCos[i]);
                weights[i] = w;
                weights[len - i] = w;
            }
            if (mid > 0) weights[mid] = weight(window, -1);
            return;
        }
        const factor = (2 * Math.PI) / len;
        const symEnd = (len - 1) >> 1;
        const dc = Math.cos(factor),
            ds = Math.sin(factor);
        let c = 1,
            s = 0;
        for (let i = 1; i <= symEnd; i++) {
            if ((i & 255) === 0) {
                const a = factor * i;
                c = Math.cos(a);
                s = Math.sin(a);
            } else {
                const nc = c * dc - s * ds;
                s = s * dc + c * ds;
                c = nc;
            }
            const w = weight(window, c);
            weights[i] = w;
            weights[len - i] = w;
        }
        if ((len & 1) === 0) weights[mid] = weight(window, -1);
    }

    function getWindow(window, len) {
        const key = window + ":" + len;
        const isPow2 = (len & (len - 1)) === 0;
        if (isPow2) {
            let entry = windowCache.get(key);
            if (entry) {
                windowCache.delete(key);
                windowCache.set(key, entry);
                return entry;
            }
            const weights = new Float64Array(len);
            fillWindowWeights(weights, window, len);
            // Periodic cosine-sum harmonics sum identically to zero for len >= MIN_FFT_SAMPLES > 4.
            entry = { weights, sum: len * offsetWeights[window][0] };
            if (windowCache.size >= WINDOW_CACHE_MAX) {
                const oldest = windowCache.keys().next().value;
                windowCache.delete(oldest);
            }
            windowCache.set(key, entry);
            return entry;
        }
        if (lastNonPow2Key === key && lastNonPow2Entry) return lastNonPow2Entry;
        windowScratch = ensureScratch(windowScratch, len);
        const weights = windowScratch.subarray(0, len);
        fillWindowWeights(weights, window, len);
        lastNonPow2Key = key;
        lastNonPow2Entry = { weights, sum: len * offsetWeights[window][0] };
        return lastNonPow2Entry;
    }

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
        const options = { fftSize, window, removeDc, sourceMode, maxPoints };
        if (raw.live !== undefined && typeof raw.live !== "boolean") invalid("live");
        if (raw.live) options.live = true;
        // Only a moving automatic window carries the previous per-channel sizes.
        // They belong to this panel, never to the shared history or saved UI.
        const { autoSizes } = raw;
        if (autoSizes === undefined) return options;
        if (fftSize !== "auto" || !Array.isArray(autoSizes) || autoSizes.length > MAX_FFT_SERIES) invalid("autoSizes");
        for (const pair of autoSizes) {
            if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string") invalid("autoSizes");
            const size = pair[1];
            if (!Number.isInteger(size) || size < MIN_FFT_SAMPLES || size > AUTO_MAX_SIZE || (size & (size - 1)) !== 0)
                invalid("autoSizes");
        }
        return { ...options, autoSizes };
    }

    function fftReadLimit({ fftSize, maxPoints, sourceMode = "viewport", autoSizes = undefined }) {
        if (fftSize === "auto") {
            if (!autoSizes) return maxPoints;
            if (sourceMode === "viewport") return Math.min(maxPoints, AUTO_MAX_SIZE * 2);
            const largest = autoSizes.length ? Math.max(...autoSizes.map(([, size]) => size)) : AUTO_MAX_SIZE;
            return Math.min(maxPoints, Math.max(256, 2 * largest));
        }
        return Math.min(maxPoints, Math.max(1024, fftSize * 2));
    }

    function pickViewportPow2(length, cap) {
        const clamped = Math.min(length, cap);
        const floorPow = 2 ** Math.floor(Math.log2(clamped));
        const ceilPow = floorPow << 1;
        // Avoid halving the window when a few samples drop out at a power-of-two boundary.
        if (ceilPow <= cap && clamped >= ceilPow * 0.95) return ceilPow;
        return Math.max(MIN_FFT_SAMPLES, floorPow);
    }

    function viewportSize(length, previous) {
        // The 95% promotion and 75% retention thresholds also govern post-gap recovery.
        if (previous && length >= previous * 0.75 && length < previous * 2 * 0.95) return previous;
        return pickViewportPow2(length, AUTO_MAX_SIZE);
    }

    function selectSize({ fftSize, sourceMode = "viewport", autoSizes = undefined }, name, length, sampleRateHz) {
        if (typeof fftSize === "number") return fftSize;
        if (!autoSizes) return pickViewportPow2(length, MAX_FFT_POINTS);
        const previous = autoSizes.find(([id]) => id === name)?.[1];
        if (sourceMode === "viewport") return viewportSize(length, previous);
        // Latest mode keeps a responsive ~1 s sliding window. Pad short captures instead of
        // halving the FFT whenever one point drops out, with hysteresis around rounding edges.
        const target = sampleRateHz;
        if (previous && target >= previous * 0.6 && target <= previous * 1.65) return previous;
        return Math.min(AUTO_MAX_SIZE, Math.max(MIN_FFT_SAMPLES, 2 ** Math.round(Math.log2(target))));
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

    function parseDigits(str, from, to) {
        let acc = 0;
        for (let k = from; k < to; k++) {
            const d = str.charCodeAt(k) - 48;
            if (d < 0 || d > 9) return -1;
            acc = acc * 10 + d;
        }
        return acc;
    }

    function isIntegerDecimal(str) {
        const len = str.length;
        if (len === 0) return false;
        let i = str.charCodeAt(0) === 45 ? 1 : 0;
        if (i === len) return false;
        for (; i < len; i++) {
            const d = str.charCodeAt(i) - 48;
            if (d < 0 || d > 9) return false;
        }
        return true;
    }

    function isSortedTexts(texts) {
        for (let i = 1; i < texts.length; i++) {
            if (texts[i][0] < texts[i - 1][0]) return false;
        }
        return true;
    }

    function lowerBoundTexts(texts, target) {
        let lo = 0,
            hi = texts.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (texts[mid][0] < target) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    function sliceValues(values, start, end) {
        return values.subarray ? values.subarray(start, end + 1) : values.slice(start, end + 1);
    }

    function valueToExactBigInt(v) {
        if (Number.isSafeInteger(v)) return BigInt(v);
        if (!Number.isFinite(v)) return null;
        // History omits text when the original decimal equals String(v), even for unsafe integers
        // whose shortest decimal representation differs from the exact binary float value.
        const text = String(v);
        return isIntegerDecimal(text) ? BigInt(text) : null;
    }

    // Rebase only the slice [srcStart..srcEnd] (every sample in this slice is already valid).
    // Preserves exact integer differences before any floating-point arithmetic, including u64/i64
    // channels with exact decimal texts and unsafe integer floats without texts.
    function rebaseRange(raw, srcStart, srcEnd) {
        const { values, texts, item } = raw;
        const count = srcEnd - srcStart + 1;
        if (raw.exactValues) {
            const base = raw.exactValues[srcStart];
            rebaseScratch = ensureScratch(rebaseScratch, count);
            for (let i = 0; i < count; i++) rebaseScratch[i] = Number(raw.exactValues[srcStart + i] - base);
            return { slice: rebaseScratch.subarray(0, count), base: Number(base) };
        }
        let hasTextsInRange = false;
        let sorted = true;
        let textPos = 0;
        let exactMap = null;
        if (texts?.length) {
            sorted = isSortedTexts(texts);
            if (sorted) {
                textPos = lowerBoundTexts(texts, srcStart);
                hasTextsInRange = textPos < texts.length && texts[textPos][0] <= srcEnd;
            } else {
                exactMap = new Map();
                for (let k = 0; k < texts.length; k++) {
                    const entry = texts[k];
                    if (entry[0] >= srcStart && entry[0] <= srcEnd) exactMap.set(entry[0], entry[1]);
                }
                hasTextsInRange = exactMap.size > 0;
            }
        }
        if (!hasTextsInRange) {
            if (item && DIRECT_VALUE_TYPES.has(item.type)) {
                return { slice: sliceValues(values, srcStart, srcEnd), base: 0 };
            }
            let hasUnsafeInt = false;
            for (let i = srcStart; i <= srcEnd; i++) {
                const v = values[i];
                if ((v > 9007199254740991 || v < -9007199254740991) && Number.isInteger(v)) {
                    hasUnsafeInt = true;
                    break;
                }
            }
            if (!hasUnsafeInt) return { slice: sliceValues(values, srcStart, srcEnd), base: 0 };
            const baseBig = valueToExactBigInt(values[srcStart]);
            if (baseBig === null) return { slice: sliceValues(values, srcStart, srcEnd), base: 0 };
            const out = (rebaseScratch = ensureScratch(rebaseScratch, count)).subarray(0, count);
            out[0] = 0;
            for (let i = srcStart + 1; i <= srcEnd; i++) {
                const big = valueToExactBigInt(values[i]);
                if (big === null) return { slice: sliceValues(values, srcStart, srcEnd), base: 0 };
                out[i - srcStart] = Number(big - baseBig);
            }
            return { slice: out, base: Number(baseBig) };
        }

        const out = (rebaseScratch = ensureScratch(rebaseScratch, count)).subarray(0, count);
        let tCursor = textPos;
        const textLen = texts.length;
        const getText = sorted
            ? (idx) => {
                  while (tCursor < textLen && texts[tCursor][0] < idx) tCursor++;
                  return tCursor < textLen && texts[tCursor][0] === idx ? texts[tCursor][1] : undefined;
              }
            : (idx) => exactMap.get(idx);

        let parsedHi = 0,
            parsedLo = 0;
        function parseHiLo(str) {
            const neg = str.charCodeAt(0) === 45;
            const start = neg ? 1 : 0;
            const digits = str.length - start;
            if (digits <= 0 || digits > 20) return false;
            let hi = 0,
                lo;
            if (digits <= 9) {
                lo = parseDigits(str, start, str.length);
            } else {
                const split = str.length - 9;
                hi = parseDigits(str, start, split);
                lo = parseDigits(str, split, str.length);
            }
            if (hi < 0 || lo < 0) return false;
            parsedHi = neg ? -hi : hi;
            parsedLo = neg ? -lo : lo;
            return true;
        }

        // Parse base from srcStart into exact (baseHi * 1e9 + baseLo) so differences stay exact
        // across 10^9 borrow/carry boundaries without BigInt allocation in the sample loop.
        const firstText = getText(srcStart);
        const baseStr = firstText !== undefined ? firstText : String(values[srcStart]);
        if (!isIntegerDecimal(baseStr)) return { slice: sliceValues(values, srcStart, srcEnd), base: 0 };
        const baseBig = BigInt(baseStr);
        const useHiLo = parseHiLo(baseStr);
        const baseHi = parsedHi,
            baseLo = parsedLo;
        const baseNeg = baseStr.charCodeAt(0) === 45;
        const baseSign = baseNeg ? -1 : 1;
        const baseStrLen = baseStr.length;
        const prefixLen = useHiLo && baseStrLen - (baseNeg ? 1 : 0) > 9 ? baseStrLen - 9 : 0;
        const prefix = prefixLen ? baseStr.slice(0, prefixLen) : "";
        const absBaseLo = baseNeg ? -baseLo : baseLo;
        out[0] = 0;

        for (let i = srcStart + 1; i <= srcEnd; i++) {
            const text = getText(i);
            if (text !== undefined) {
                if (prefixLen && text.length === baseStrLen && text.startsWith(prefix)) {
                    const lo = parseDigits(text, prefixLen, baseStrLen);
                    if (lo >= 0) {
                        out[i - srcStart] = baseSign * (lo - absBaseLo);
                        continue;
                    }
                }
                if (useHiLo && parseHiLo(text)) {
                    const dHi = parsedHi - baseHi;
                    if (dHi >= -9000000 && dHi <= 9000000) {
                        out[i - srcStart] = dHi * 1e9 + (parsedLo - baseLo);
                        continue;
                    }
                }
                if (!isIntegerDecimal(text)) return { slice: sliceValues(values, srcStart, srcEnd), base: 0 };
                out[i - srcStart] = Number(BigInt(text) - baseBig);
            } else {
                const big = valueToExactBigInt(values[i]);
                if (big === null) return { slice: sliceValues(values, srcStart, srcEnd), base: 0 };
                out[i - srcStart] = Number(big - baseBig);
            }
        }
        return { slice: out, base: Number(baseBig) };
    }

    // Pack dense integer text without choosing a baseline. Only the compute worker
    // knows which segment and interpolation neighbours will contribute to the FFT.
    function packChannelForTransfer(raw) {
        const { values, times, present, texts, item } = raw;
        if (!texts?.length || !times?.length || (item?.type !== "i64" && item?.type !== "u64")) return raw;
        const exactValues = item.type === "u64" ? new BigUint64Array(values.length) : new BigInt64Array(values.length);
        const sorted = isSortedTexts(texts);
        const byIndex = sorted ? null : new Map(texts);
        let cursor = 0;
        for (let i = 0; i < values.length; i++) {
            if (present?.[i] === 0 || !Number.isFinite(times[i]) || !Number.isFinite(values[i])) continue;
            if (sorted) while (cursor < texts.length && texts[cursor][0] < i) cursor++;
            const text = sorted ? (texts[cursor]?.[0] === i ? texts[cursor][1] : undefined) : byIndex.get(i);
            if (text !== undefined && !isIntegerDecimal(text)) return raw;
            const value = text === undefined ? valueToExactBigInt(values[i]) : BigInt(text);
            if (value === null) return raw;
            exactValues[i] = value;
            // A malformed or out-of-range value must not wrap modulo 2^64.
            if (exactValues[i] !== value) return raw;
        }
        return { ...raw, exactValues, texts: [] };
    }

    // Floyd-Rivest O(N) exact selection. Partitions arr[left..right] so arr[k] is in its sorted
    // position, arr[left..k-1] <= arr[k], and arr[k+1..right] >= arr[k].
    function selectK(arr, k, left, right) {
        while (right > left) {
            if (right - left > 600) {
                const n = right - left + 1;
                const i = k - left + 1;
                const z = Math.log(n);
                const s = 0.5 * Math.exp((2 * z) / 3);
                const sd = 0.5 * Math.sqrt((z * s * (n - s)) / n) * (i - n / 2 < 0 ? -1 : 1);
                const newLeft = Math.max(left, Math.floor(k - (i * s) / n + sd));
                const newRight = Math.min(right, Math.floor(k + ((n - i) * s) / n + sd));
                selectK(arr, k, newLeft, newRight);
            }
            const t = arr[k];
            let i = left,
                j = right;
            arr[k] = arr[left];
            arr[left] = t;
            if (arr[right] > t) {
                arr[left] = arr[right];
                arr[right] = t;
            }
            while (i < j) {
                const tmp = arr[i];
                arr[i] = arr[j];
                arr[j] = tmp;
                i++;
                j--;
                while (arr[i] < t) i++;
                while (arr[j] > t) j--;
            }
            if (arr[left] === t) {
                arr[left] = arr[j];
                arr[j] = t;
            } else {
                j++;
                arr[right] = arr[j];
                arr[j] = t;
            }
            if (j <= k) left = j + 1;
            if (k <= j) right = j - 1;
        }
        return arr[k];
    }

    function percentileSelect(arr, length, p, left, right) {
        const index = (length - 1) * p;
        const lo = Math.floor(index);
        const hi = Math.ceil(index);
        const vlo = selectK(arr, lo, left, right);
        if (hi === lo) return vlo;
        let vhi = arr[lo + 1];
        for (let i = lo + 2; i <= right; i++) {
            if (arr[i] < vhi) vhi = arr[i];
        }
        return vlo + (vhi - vlo) * (index - lo);
    }

    // At current Unix millisecond timestamps a Float64 tick is 1/4096 ms. Count
    // exact ticks on dense captures; never round a different clock onto this grid.
    function tickQuantiles(steps, length) {
        const scale = 4096;
        tickCounts ??= new Uint32Array(2 * scale);
        tickCounts.fill(0);
        let covered = 0;
        for (let i = 0; i < length; i++) {
            const tick = steps[i] * scale;
            if (!Number.isInteger(tick)) return null;
            if (tick < tickCounts.length) {
                tickCounts[tick]++;
                covered++;
            }
        }
        if (covered <= Math.ceil((length - 1) * 0.95)) return null;
        let bin = -1,
            count = 0;
        function quantile(p) {
            const index = (length - 1) * p;
            while (count <= index) count += tickCounts[++bin];
            const lo = bin;
            while (count <= Math.ceil(index)) count += tickCounts[++bin];
            return (lo + (bin - lo) * (index - Math.floor(index))) / scale;
        }
        return { p05: quantile(0.05), p50: quantile(0.5), p95: quantile(0.95) };
    }

    function normalizeGaps(gaps) {
        if (!gaps || !gaps.length) return null;
        let sorted = true;
        for (let i = 1; i < gaps.length; i++) {
            if (gaps[i] < gaps[i - 1]) {
                sorted = false;
                break;
            }
        }
        if (sorted) return gaps;
        return Uint32Array.from(gaps).sort();
    }

    // Restored history and adaptive probes can change cadence without a UI event.
    // Require a usable tail, sustained out-of-band intervals, and pre-cut rate
    // confirmation so transient USB/OS hiccups cannot chop an otherwise valid window.
    function cadenceStart(times, present, values, gaps) {
        const n = MIN_FFT_SAMPLES - 1;
        const sustained = 8;
        const maxTransientBurst = 128;
        if (times.length < MIN_FFT_SAMPLES + sustained) return 0;
        const tail = shortCadence;
        let start = times.length - 1,
            count = 0;
        let gCursor = gaps ? gaps.length - 1 : -1;
        const validAt = (idx) =>
            (!present || present[idx] !== 0) && Number.isFinite(times[idx]) && Number.isFinite(values[idx]);
        // Scan gaps backwards with the intervals, including during burst confirmation.
        function validStep(index) {
            while (gCursor >= 0 && gaps[gCursor] > index) gCursor--;
            if ((gCursor >= 0 && gaps[gCursor] === index) || !validAt(index) || !validAt(index - 1)) return 0;
            return times[index] - times[index - 1];
        }
        // A missing value or an incomplete run after a break must not send
        // the cadence estimate back to the old, more populous sampling rate.
        for (; start > sustained && count < n; start--) {
            const step = validStep(start);
            if (step > 0) tail[count++] = step;
            else count = 0;
        }
        if (count < n) return 0;
        tail.sort();
        const dt = tail[7];
        if (tail[1] < dt / 1.4 || tail[n - 2] > dt * 1.4) return 0;
        let low = dt / 1.65,
            high = dt * 1.65;
        const tailGapCursor = gCursor;
        let checkedTail = false;
        let slow = 0,
            fast = 0;
        for (let i = start; i > 0; i--) {
            const step = times[i] - times[i - 1];
            slow = step > high ? slow + 1 : 0;
            fast = step > 0 && step < low ? fast + 1 : 0;
            if (slow !== sustained && fast !== sustained) continue;

            // For distant candidates confirm the reference against a longer tail. A brief
            // speed fluctuation in the last 15 samples must not reclassify the whole history.
            if (!checkedTail && i + sustained <= start + n - cadenceScratch.length) {
                checkedTail = true;
                // A closer burst may already have advanced the gap cursor past this tail.
                gCursor = tailGapCursor;
                while (count < cadenceScratch.length) {
                    const s = validStep(start + n - count);
                    if (!(s > 0)) break;
                    cadenceScratch[count++] = s;
                }
                if (count === cadenceScratch.length) {
                    const median = cadenceScratch.sort()[count >> 1];
                    low = Math.min(dt, median) / 1.65;
                    high = Math.max(dt, median) * 1.65;
                    // Recheck just the candidate with the confirmed bounds.
                    slow = fast = 0;
                    i += sustained;
                    continue;
                }
            }

            // Several short stalls can surround the first normal interval. Search the bounded
            // pre-burst region for a matching cadence instead of trusting just that first block.
            // Count in-band intervals in the last 15 steps without allocating or sorting again.
            let mask = 0,
                matches = 0,
                valid = 0;
            let j = i - 1;
            for (; j > 0 && i - j <= maxTransientBurst + n; j--) {
                const s = validStep(j);
                if (!(s > 0)) break;
                const match = Number(s >= low && s <= high);
                matches += match - ((mask >>> (n - 1)) & 1);
                mask = (mask << 1) | match;
                valid++;
                if (matches > n / 2) break;
            }
            if (valid < 6 || matches <= Math.min(valid, n) / 2) return i + sustained - 1;
            slow = fast = 0;
            i = j + 1;
        }
        return 0;
    }

    function selectSegment(raw, opts, first = 0) {
        const { times, present, values } = raw;
        const len = times.length;
        const gaps = normalizeGaps(raw.gaps);
        const gLen = gaps ? gaps.length : 0;
        const maxSteps = Math.max(0, len - first - 1);
        stepsScratch = ensureScratch(stepsScratch, maxSteps);
        const stepsBuf = stepsScratch;
        let stepCount = 0;
        let minStep = Infinity,
            maxStep = -Infinity;
        let gCursor = 0;
        if (gLen) while (gCursor < gLen && gaps[gCursor] <= first) gCursor++;
        let nextGap = gCursor < gLen ? gaps[gCursor] : len;
        let prevT = len > first ? times[first] : NaN;
        let prevValid =
            len > first &&
            (!present || present[first] !== 0) &&
            prevT - prevT === 0 &&
            values[first] - values[first] === 0;
        let allValid = prevValid;
        let monotone = true;
        let i = first + 1;
        if (!present && prevValid) {
            for (; i < len; i++) {
                const t = times[i];
                const v = values[i];
                if (i === nextGap) {
                    if (t - t !== 0 || v - v !== 0) break;
                    while (gCursor < gLen && gaps[gCursor] <= i) gCursor++;
                    nextGap = gCursor < gLen ? gaps[gCursor] : len;
                    prevT = t;
                    continue;
                }
                const step = t - prevT;
                if (!(step > 0) || t === Infinity || v - v !== 0) break;
                stepsBuf[stepCount++] = step;
                if (step < minStep) minStep = step;
                if (step > maxStep) maxStep = step;
                prevT = t;
            }
        }
        for (; i < len; i++) {
            const t = times[i];
            const curValid = (!present || present[i] !== 0) && t - t === 0 && values[i] - values[i] === 0;
            if (!curValid) allValid = false;
            let isGap = false;
            if (i === nextGap) {
                isGap = true;
                while (gCursor < gLen && gaps[gCursor] <= i) gCursor++;
                nextGap = gCursor < gLen ? gaps[gCursor] : len;
            }
            if (prevValid && curValid && !isGap) {
                const step = t - prevT;
                if (step > 0) {
                    stepsBuf[stepCount++] = step;
                    if (step < minStep) minStep = step;
                    if (step > maxStep) maxStep = step;
                } else {
                    monotone = false;
                }
            }
            prevT = t;
            prevValid = curValid;
        }
        // No interval can deviate from the tail median by 1.65x if the entire
        // distribution fits that band. Only rebuild steps after a confirmed cut.
        if (!first && maxStep > minStep * 1.65) {
            const cut = cadenceStart(times, present, values, gaps);
            if (cut > 0) return selectSegment(raw, opts, cut);
        }
        const exactUniform = stepCount > 0 && minStep === maxStep;
        const uniform = exactUniform || (stepCount > 0 && minStep > 0 && maxStep - minStep <= minStep * 1e-10);
        const makeSeg = (segStart, segLen, gapCount, reused, extra = {}) => ({
            start: segStart,
            length: segLen,
            gapCount,
            reused,
            stepsOffset: 0,
            quantiles: null,
            dt: exactUniform ? minStep : 0,
            uniform,
            exactUniform,
            minStep,
            midIdx: -1,
            allValid: true,
            ...extra
        });
        // Because p50 >= minStep always and threshold(x) is non-decreasing, maxStep <= minThreshold
        // guarantees zero implicit gaps without running a Pass-1 Floyd-Rivest median.
        const minThreshold = minStep < 0.5 ? 8 * minStep : Math.max(8 * minStep, minStep + 5);
        const noImplicitGaps = stepCount > 0 && maxStep <= minThreshold;
        // Fast path 1: every sample from `first` onward is valid, strictly monotone, gap-free and within threshold.
        if (allValid && monotone && stepCount === maxSteps && noImplicitGaps) {
            return makeSeg(first, len - first, first ? 1 : 0, true);
        }
        const prevAuto = opts?.autoSizes?.find(([id]) => id === raw.name)?.[1];
        const desiredSize = typeof opts.fftSize === "number" ? opts.fftSize : MAX_FFT_POINTS;
        // A string of short gaps can otherwise hold a large pre-gap transform for seconds.
        // Use sample time, not wall time, and never join disjoint runs to fill a window.
        const liveCutoff = opts.autoSizes || opts.live ? times[len - 1] - LIVE_HOLD_MS : -Infinity;
        let start = first,
            best = first,
            length = 0,
            longest = 0,
            minReplace = MIN_FFT_SAMPLES,
            runs = first ? 1 : 0;
        const considerRun = (runStart, runEnd) => {
            const count = runEnd - runStart;
            if (count <= 0) return false;
            runs++;
            if (
                times[runEnd - 1] >= liveCutoff &&
                (count >= minReplace || (length < MIN_FFT_SAMPLES && count >= length))
            ) {
                best = runStart;
                length = count;
                if (!opts.autoSizes) {
                    minReplace = Math.max(MIN_FFT_SAMPLES, Math.floor(Math.min(count, desiredSize) * 0.25));
                } else if (count > longest && longest < AUTO_MAX_SIZE && count >= MIN_FFT_SAMPLES) {
                    // Compare with the longest fresh run, never a succession of shorter replacements.
                    // A near-tie may follow the tail only if it also retains the viewport FFT size.
                    longest = Math.min(count, AUTO_MAX_SIZE);
                    minReplace = Math.max(MIN_FFT_SAMPLES, longest * 0.9);
                    if (opts.sourceMode === "viewport") {
                        const size = viewportSize(longest, prevAuto);
                        minReplace = Math.max(minReplace, size * (size === prevAuto ? 0.75 : 0.95));
                    }
                }
                return true;
            }
            return false;
        };
        // Fast path 2: all samples valid, monotone, zero implicit gaps -> split only at explicit gaps in O(gLen)
        // and reuse the exact contiguous slice inside stepsBuf without rescanning or rebuilding steps.
        if (allValid && monotone && gLen > 0 && noImplicitGaps) {
            let uniqueGaps = 0;
            let bestGapsBefore = 0;
            let prevGap = first;
            for (let k = 0; k < gLen; k++) {
                const g = gaps[k];
                if (g <= prevGap) continue;
                if (g >= len) break;
                if (considerRun(start, g)) bestGapsBefore = uniqueGaps;
                uniqueGaps++;
                prevGap = g;
                start = g;
            }
            if (considerRun(start, len)) bestGapsBefore = uniqueGaps;
            return makeSeg(best, length, Math.max(0, runs - 1), length >= 2, {
                stepsOffset: best - first - bestGapsBefore
            });
        }
        let dt = 0,
            quantiles = null,
            midIdx = -1;
        if (stepCount > 0) {
            if (uniform) {
                dt = minStep;
            } else {
                midIdx = Math.floor((stepCount - 1) * 0.5);
                if (stepCount >= 1024 && stepCount === maxSteps && times[first] >= 2 ** 40 && minStep < 2)
                    quantiles = tickQuantiles(stepsBuf, stepCount);
                dt = quantiles?.p50 ?? percentileSelect(stepsBuf, stepCount, 0.5, 0, stepCount - 1);
            }
        }
        const threshold = dt < 0.5 ? 8 * dt : Math.max(8 * dt, dt + 5);
        if (allValid && monotone && stepCount > 0 && stepCount === maxSteps && maxStep <= threshold) {
            return makeSeg(first, len - first, first ? 1 : 0, true, { quantiles, dt, midIdx });
        }
        gCursor = 0;
        if (gLen) while (gCursor < gLen && gaps[gCursor] < first) gCursor++;
        for (let i = first; i <= len; i++) {
            const missing =
                i === len || (present && present[i] === 0) || !Number.isFinite(times[i]) || !Number.isFinite(values[i]);
            let isGap = false;
            if (!missing && gLen && i > start) {
                while (gCursor < gLen && gaps[gCursor] < i) gCursor++;
                isGap = gCursor < gLen && gaps[gCursor] === i;
            }
            if (
                !missing &&
                (i === start || (!isGap && times[i] > times[i - 1] && times[i] - times[i - 1] <= threshold))
            )
                continue;
            considerRun(start, i);
            start = missing ? i + 1 : i;
        }
        const reused = best === first && length === len - first && stepCount === length - 1;
        return makeSeg(best, length, Math.max(0, runs - 1), reused, {
            quantiles: reused ? quantiles : null,
            dt,
            midIdx: reused ? midIdx : -1,
            allValid
        });
    }

    function quantilesOf(buf, n, startTime, minStep) {
        const q = n >= 1024 && startTime >= 2 ** 40 && minStep < 2 ? tickQuantiles(buf, n) : null;
        if (q) return q;
        const midIdx = Math.floor((n - 1) * 0.5);
        return {
            p50: percentileSelect(buf, n, 0.5, 0, n - 1),
            p05: percentileSelect(buf, n, 0.05, 0, midIdx),
            p95: percentileSelect(buf, n, 0.95, midIdx + 1, n - 1)
        };
    }

    function measureTiming(times, seg) {
        const { start, length, reused } = seg;
        const end = start + length - 1;
        const n = length - 1;
        const meanDt = (times[end] - times[start]) / n;
        let p50, p05, p95, uniform, exactUniform;
        if (reused || seg.uniform) {
            uniform = seg.uniform;
            exactUniform = seg.exactUniform;
            if (uniform) {
                p50 = p05 = p95 = exactUniform ? seg.dt : meanDt;
            } else if (seg.quantiles) {
                ({ p50, p05, p95 } = seg.quantiles);
            } else {
                const off = seg.stepsOffset || 0;
                const buf = off ? stepsScratch.subarray(off, off + n) : stepsScratch;
                if (seg.midIdx >= 0) {
                    p50 = seg.dt;
                    p05 = percentileSelect(buf, n, 0.05, 0, seg.midIdx);
                    p95 = percentileSelect(buf, n, 0.95, seg.midIdx + 1, n - 1);
                } else {
                    ({ p50, p05, p95 } = quantilesOf(buf, n, times[start], seg.minStep));
                }
            }
        } else {
            stepsScratch = ensureScratch(stepsScratch, n);
            let minStep = Infinity,
                maxStep = -Infinity;
            for (let i = 0; i < n; i++) {
                const step = times[start + i + 1] - times[start + i];
                stepsScratch[i] = step;
                if (step < minStep) minStep = step;
                if (step > maxStep) maxStep = step;
            }
            exactUniform = minStep === maxStep;
            uniform = exactUniform || (minStep > 0 && maxStep - minStep <= minStep * 1e-10);
            if (uniform) {
                p50 = p05 = p95 = exactUniform ? minStep : meanDt;
            } else {
                ({ p50, p05, p95 } = quantilesOf(stepsScratch, n, times[start], minStep));
            }
        }
        // Preserve nominal clock period only when a steady clock drops occasional whole ticks
        // (strongly left-packed intervals at p50 with >=1.8x dropped-tick spikes). For quantized
        // clocks, USB burst pairs, and normal jitter, meanDt avoids discrete window-width jumps.
        const droppedTickClock = !uniform && p95 >= p50 * 1.8 && p05 >= p50 * 0.9 && meanDt - p05 < (p95 - p05) * 0.35;
        const dt = uniform || droppedTickClock ? p50 : meanDt;
        const jitterRatio = (p95 - p05) / dt;
        const timing = {
            sampleRateHz: 1000 / dt,
            jitterRatio,
            highJitter: jitterRatio > 0.5,
            resampled: jitterRatio > 0.02
        };
        if (!timing.resampled) return { dt, timing, signalLen: length, resampledTruncated: false };
        // Anchor the grid at the newest sample, including when the grid exceeds the point budget.
        const rawCount = droppedTickClock ? 1 + Math.floor((times[end] - times[start]) / dt) : length;
        return {
            dt,
            timing,
            signalLen: Math.min(MAX_FFT_POINTS, rawCount),
            resampledTruncated: rawCount > MAX_FFT_POINTS
        };
    }

    function findResampleLeft(times, start, end, targetTime) {
        let lo = start + 1,
            hi = end;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (times[mid] <= targetTime) lo = mid + 1;
            else hi = mid;
        }
        return lo - 1;
    }

    function radix4Unit(re, im, i0, i1, i2, i3) {
        const r0 = re[i0],
            m0 = im[i0],
            r1 = re[i1],
            m1 = im[i1],
            r2 = re[i2],
            m2 = im[i2],
            r3 = re[i3],
            m3 = im[i3];
        const t0r = r0 + r1,
            t0i = m0 + m1,
            t1r = r0 - r1,
            t1i = m0 - m1;
        const t2r = r2 + r3,
            t2i = m2 + m3,
            t3r = r2 - r3,
            t3i = m2 - m3;
        re[i0] = t0r + t2r;
        im[i0] = t0i + t2i;
        re[i1] = t1r + t3i;
        im[i1] = t1i - t3r;
        re[i2] = t0r - t2r;
        im[i2] = t0i - t2i;
        re[i3] = t1r - t3i;
        im[i3] = t1i + t3r;
    }

    // Mixed-radix-8/4 complex DIT FFT on bit-reversed (re, im) of length M = N/2,
    // using a fused Radix-8 first stage when log2(M) is odd and packed per-stage twiddles.
    function complexFft(re, im, plan) {
        const m = re.length;
        const { stages, bits } = plan;
        let span;
        if (bits & 1) {
            const s12 = Math.SQRT1_2;
            for (let i = 0; i < m; i += 8) {
                const x0r = re[i],
                    x0i = im[i],
                    x1r = re[i + 1],
                    x1i = im[i + 1];
                const x2r = re[i + 2],
                    x2i = im[i + 2],
                    x3r = re[i + 3],
                    x3i = im[i + 3];
                const x4r = re[i + 4],
                    x4i = im[i + 4],
                    x5r = re[i + 5],
                    x5i = im[i + 5];
                const x6r = re[i + 6],
                    x6i = im[i + 6],
                    x7r = re[i + 7],
                    x7i = im[i + 7];
                const a0r = x0r + x1r,
                    a0i = x0i + x1i,
                    a1r = x0r - x1r,
                    a1i = x0i - x1i;
                const a2r = x2r + x3r,
                    a2i = x2i + x3i,
                    a3r = x2r - x3r,
                    a3i = x2i - x3i;
                const a4r = x4r + x5r,
                    a4i = x4i + x5i,
                    a5r = x4r - x5r,
                    a5i = x4i - x5i;
                const a6r = x6r + x7r,
                    a6i = x6i + x7i,
                    a7r = x6r - x7r,
                    a7i = x6i - x7i;
                const t0r = a0r + a2r,
                    t0i = a0i + a2i,
                    t1r = a0r - a2r,
                    t1i = a0i - a2i;
                const t2r = a4r + a6r,
                    t2i = a4i + a6i,
                    t3r = a4r - a6r,
                    t3i = a4i - a6i;
                re[i] = t0r + t2r;
                im[i] = t0i + t2i;
                re[i + 2] = t1r + t3i;
                im[i + 2] = t1i - t3r;
                re[i + 4] = t0r - t2r;
                im[i + 4] = t0i - t2i;
                re[i + 6] = t1r - t3i;
                im[i + 6] = t1i + t3r;
                const r2 = s12 * (a5r + a5i),
                    m2 = s12 * (a5i - a5r);
                const r3 = s12 * (a7i - a7r),
                    m3 = -s12 * (a7r + a7i);
                const u0r = a1r + a3i,
                    u0i = a1i - a3r,
                    u1r = a1r - a3i,
                    u1i = a1i + a3r;
                const u2r = r2 + r3,
                    u2i = m2 + m3,
                    u3r = r2 - r3,
                    u3i = m2 - m3;
                re[i + 1] = u0r + u2r;
                im[i + 1] = u0i + u2i;
                re[i + 3] = u1r + u3i;
                im[i + 3] = u1i - u3r;
                re[i + 5] = u0r - u2r;
                im[i + 5] = u0i - u2i;
                re[i + 7] = u1r - u3i;
                im[i + 7] = u1i + u3r;
            }
            span = 32;
        } else {
            for (let i = 0; i < m; i += 4) radix4Unit(re, im, i, i + 1, i + 2, i + 3);
            span = 16;
        }
        for (let sIdx = 0; span <= m; span <<= 2, sIdx++) {
            const q = span >> 2;
            const tw = stages[sIdx];
            for (let base = 0; base < m; base += span) {
                radix4Unit(re, im, base, base + q, base + q * 2, base + q * 3);
                for (let k = 1, ti = 0; k < q; k++, ti += 6) {
                    const c1 = tw[ti],
                        s1 = tw[ti + 1],
                        c2 = tw[ti + 2],
                        s2 = tw[ti + 3],
                        c3 = tw[ti + 4],
                        s3 = tw[ti + 5];
                    const i0 = base + k,
                        i1 = i0 + q,
                        i2 = i1 + q,
                        i3 = i2 + q;
                    const r0 = re[i0],
                        m0 = im[i0];
                    const xr1 = re[i1],
                        xi1 = im[i1];
                    const xr2 = re[i2],
                        xi2 = im[i2];
                    const xr3 = re[i3],
                        xi3 = im[i3];
                    const r1 = c2 * xr1 - s2 * xi1,
                        m1 = s2 * xr1 + c2 * xi1;
                    const r2 = c1 * xr2 - s1 * xi2,
                        m2 = s1 * xr2 + c1 * xi2;
                    const r3 = c3 * xr3 - s3 * xi3,
                        m3 = s3 * xr3 + c3 * xi3;
                    const t0r = r0 + r1,
                        t0i = m0 + m1;
                    const t1r = r0 - r1,
                        t1i = m0 - m1;
                    const t2r = r2 + r3,
                        t2i = m2 + m3;
                    const t3r = r2 - r3,
                        t3i = m2 - m3;
                    re[i0] = t0r + t2r;
                    im[i0] = t0i + t2i;
                    re[i1] = t1r + t3i;
                    im[i1] = t1i - t3r;
                    re[i2] = t0r - t2r;
                    im[i2] = t0i - t2i;
                    re[i3] = t1r - t3i;
                    im[i3] = t1i + t3r;
                }
            }
        }
    }

    function magnitudeOf(r, m) {
        const raw = Math.sqrt(r * r + m * m);
        return Number.isFinite(raw) ? raw : Math.hypot(r, m);
    }

    // Closed-form Dirichlet kernel evaluator for a zero-padded periodic cosine-sum window at bin k.
    // Reuses plan.cos/sin with zero trig calls in the hot loop and no secondary FFT allocation.
    function createDirichletOffset(window, len, size, base, plan) {
        const weights = offsetWeights[window];
        const pCount = weights.length - 1;
        const mc = new Float64Array(pCount + 1);
        const ms = new Float64Array(pCount + 1);
        const stepL = (2 * Math.PI) / len;
        for (let m = 0; m <= pCount; m++) {
            mc[m] = Math.cos(stepL * m);
            ms[m] = Math.sin(stepL * m);
        }
        const half = size >> 1;
        const mask = size - 1;
        const { cos, sin } = plan;
        const c0 = weights[0];
        let outR = 0,
            outI = 0;
        return {
            eval(k) {
                const kl = (k * len) & mask;
                if (kl === 0) {
                    const native = (k * len) / size;
                    outR = base * len * (weights[native] ?? 0);
                    outI = 0;
                    return;
                }
                let nr, ni;
                if (kl < half) {
                    nr = 1 - cos[kl];
                    ni = -sin[kl];
                } else {
                    const idx = kl - half;
                    nr = 1 + cos[idx];
                    ni = sin[idx];
                }
                const ck = k < half ? cos[k] : -1;
                const sk = k < half ? sin[k] : 0;
                const d0r = 1 - ck,
                    d0i = -sk;
                const d0 = c0 / (d0r * d0r + d0i * d0i);
                let sr = d0r * d0,
                    si = -d0i * d0;
                for (let m = 1; m <= pCount; m++) {
                    const cm = weights[m];
                    const cmc = mc[m],
                        cms = ms[m];
                    const a1r = ck * cmc - sk * cms;
                    const a1i = ck * cms + sk * cmc;
                    const d1r = 1 - a1r,
                        d1i = -a1i;
                    const inv1 = cm / (d1r * d1r + d1i * d1i);
                    sr += d1r * inv1;
                    si -= d1i * inv1;

                    const a2r = ck * cmc + sk * cms;
                    const a2i = sk * cmc - ck * cms;
                    const d2r = 1 - a2r,
                        d2i = -a2i;
                    const inv2 = cm / (d2r * d2r + d2i * d2i);
                    sr += d2r * inv2;
                    si -= d2i * inv2;
                }
                outR = base * (nr * sr - ni * si);
                outI = base * (nr * si + ni * sr);
            },
            r: () => outR,
            i: () => outI
        };
    }

    function spectrum(signal, size, window, removeDc, base) {
        const plan = getPlan(size);
        const { rev, cos, sin, re, im } = plan;
        const m = size >> 1;
        const len = signal.length;
        let mean = 0;
        if (removeDc) {
            for (let i = 0; i < len; i++) mean += signal[i];
            mean /= len;
        }
        const preZero = len < (size * 3) >> 2;
        if (preZero) {
            re.fill(0);
            im.fill(0);
        }
        let sum;
        const pairs = len >> 1;
        if (window === "rect") {
            sum = len;
            for (let k = 0; k < pairs; k++) {
                const j = rev[k];
                const i2 = k << 1;
                re[j] = signal[i2] - mean;
                im[j] = signal[i2 + 1] - mean;
            }
            if (len & 1) {
                const j = rev[pairs];
                re[j] = signal[len - 1] - mean;
                im[j] = 0;
            }
        } else {
            const win = getWindow(window, len);
            const w = win.weights;
            sum = win.sum;
            for (let k = 0; k < pairs; k++) {
                const j = rev[k];
                const i2 = k << 1;
                re[j] = (signal[i2] - mean) * w[i2];
                im[j] = (signal[i2 + 1] - mean) * w[i2 + 1];
            }
            if (len & 1) {
                const j = rev[pairs];
                re[j] = (signal[len - 1] - mean) * w[len - 1];
                im[j] = 0;
            }
        }
        if (!preZero) {
            for (let k = (len + 1) >> 1; k < m; k++) {
                const j = rev[k];
                re[j] = 0;
                im[j] = 0;
            }
        }

        complexFft(re, im, plan);

        const magnitudes = new Float64Array(m + 1);
        const invSum = 1 / sum;
        const invSum2 = 2 / sum;
        const restoreNative = !removeDc && base !== 0 && size === len;
        const nativeWeights = restoreNative ? offsetWeights[window] : null;
        const dirichlet =
            !removeDc && base !== 0 && size > len ? createDirichletOffset(window, len, size, base, plan) : null;

        let x0r = re[0] + im[0];
        let xMr = re[0] - im[0],
            xMi = 0;
        if (restoreNative) {
            x0r += base * len * nativeWeights[0];
        } else if (dirichlet) {
            dirichlet.eval(0);
            x0r += dirichlet.r();
            dirichlet.eval(m);
            xMr += dirichlet.r();
            xMi += dirichlet.i();
        }
        magnitudes[0] = Math.abs(x0r) * invSum;
        magnitudes[m] = (xMi === 0 ? Math.abs(xMr) : magnitudeOf(xMr, xMi)) * invSum;

        const q = m >> 1;
        if (q > 0) {
            let xqr = re[q],
                xqi = -im[q];
            if (restoreNative && q < nativeWeights.length) {
                xqr += base * len * nativeWeights[q];
            } else if (dirichlet) {
                dirichlet.eval(q);
                xqr += dirichlet.r();
                xqi += dirichlet.i();
            }
            magnitudes[q] = magnitudeOf(xqr, xqi) * invSum2;
        }

        if (!restoreNative && !dirichlet) {
            for (let k = 1; k < q; k++) {
                const idx = m - k;
                const rk = re[k],
                    ik = im[k],
                    rm = re[idx],
                    im_ = im[idx];
                const er = 0.5 * (rk + rm),
                    ei = 0.5 * (ik - im_);
                const or = 0.5 * (ik + im_),
                    oi = 0.5 * (rm - rk);
                const c = cos[k],
                    s = sin[k];
                const tr = c * or - s * oi,
                    ti = s * or + c * oi;
                magnitudes[k] = magnitudeOf(er + tr, ei + ti) * invSum2;
                magnitudes[idx] = magnitudeOf(er - tr, ti - ei) * invSum2;
            }
        } else {
            const nwLen = nativeWeights ? nativeWeights.length : 0;
            for (let k = 1; k < q; k++) {
                const idx = m - k;
                const rk = re[k],
                    ik = im[k],
                    rm = re[idx],
                    im_ = im[idx];
                const er = 0.5 * (rk + rm),
                    ei = 0.5 * (ik - im_);
                const or = 0.5 * (ik + im_),
                    oi = 0.5 * (rm - rk);
                const c = cos[k],
                    s = sin[k];
                const tr = c * or - s * oi,
                    ti = s * or + c * oi;
                let xr1 = er + tr,
                    xi1 = ei + ti;
                let xr2 = er - tr,
                    xi2 = ti - ei;
                if (restoreNative) {
                    if (k < nwLen) xr1 += base * len * nativeWeights[k];
                } else {
                    dirichlet.eval(k);
                    xr1 += dirichlet.r();
                    xi1 += dirichlet.i();
                    dirichlet.eval(idx);
                    xr2 += dirichlet.r();
                    xi2 += dirichlet.i();
                }
                magnitudes[k] = magnitudeOf(xr1, xi1) * invSum2;
                magnitudes[idx] = magnitudeOf(xr2, xi2) * invSum2;
            }
        }
        return magnitudes;
    }

    function detectPeaks(magnitudes, df, maxPeaks = 3) {
        const top = [];
        const limit = Math.max(12, maxPeaks * 4);
        const len = magnitudes.length;
        if (len <= 1) return [];
        let minTop = 0;
        let prev = -Infinity;
        let cur = magnitudes[1];
        for (let bin = 1; bin < len; bin++) {
            const next = bin + 1 < len ? magnitudes[bin + 1] : 0;
            if (cur > minTop && cur > prev && cur >= next) {
                let pos = top.length;
                while (pos > 0 && cur > top[pos - 1].amplitude) pos--;
                top.splice(pos, 0, { bin, freqHz: bin * df, amplitude: cur });
                if (top.length > limit) top.pop();
                if (top.length === limit) minTop = top[limit - 1].amplitude;
            }
            prev = cur;
            cur = next;
        }
        const peaks = [];
        for (const peak of top) {
            if (peaks.every((p) => Math.abs(p.bin - peak.bin) >= 2)) peaks.push(peak);
            if (peaks.length === maxPeaks) break;
        }
        return peaks;
    }

    function arraysEqual(a, b) {
        if (a === b) return true;
        const lenA = a ? a.length : 0;
        const lenB = b ? b.length : 0;
        if (lenA !== lenB) return false;
        if (!lenA) return true;
        if (a[0] !== b[0] || a[lenA - 1] !== b[lenA - 1] || a[lenA >> 1] !== b[lenA >> 1]) return false;
        for (let i = 1; i < lenA - 1; i++) if (a[i] !== b[i]) return false;
        return true;
    }

    function allFiniteValues(values, len) {
        for (let i = 0; i < len; i++) if (!Number.isFinite(values[i])) return false;
        return true;
    }

    function buildResampleMap(times, start, end, dt, activeLen) {
        const tEnd = times[end];
        const tFirst = Math.max(times[start], tEnd - (activeLen - 1) * dt);
        const left = findResampleLeft(times, start, end, tFirst);
        const indices = new Uint32Array(activeLen);
        const alphas = new Float64Array(activeLen);
        let cur = left;
        let t0 = times[cur],
            t1 = times[cur + 1];
        let invSpan = 1 / (t1 - t0);
        for (let i = 0; i < activeLen; i++) {
            const t = i === 0 ? tFirst : tEnd - (activeLen - 1 - i) * dt;
            if (t > t1 && cur + 1 < end) {
                do {
                    cur++;
                } while (cur + 1 < end && times[cur + 1] < t);
                t0 = times[cur];
                t1 = times[cur + 1];
                invSpan = 1 / (t1 - t0);
            }
            indices[i] = cur - left;
            alphas[i] = (t - t0) * invSpan;
        }
        return { left, tFirst, tEnd, activeLen, indices, alphas };
    }

    function computeSeriesWithOpts(raw, opts, sharedPlans) {
        const { window, removeDc } = opts;
        const { name, item, source, truncated = false, times } = raw;
        const meta = { name, item, source, truncated, window, removeDc };
        if (!isScalarFftItem(item)) return { ...meta, status: "unsupportedType" };
        if (!times?.length) return { ...meta, status: "noData" };
        const prevAuto = opts.autoSizes ? opts.autoSizes.find(([id]) => id === name)?.[1] : undefined;
        let matchedPlan = null;
        if (sharedPlans && !raw.present) {
            for (let p = 0; p < sharedPlans.length; p++) {
                const candidate = sharedPlans[p];
                if (
                    (!opts.autoSizes || candidate.seg.gapCount === 0 || candidate.prevAuto === prevAuto) &&
                    arraysEqual(times, candidate.times) &&
                    arraysEqual(raw.gaps, candidate.gaps) &&
                    allFiniteValues(raw.values, times.length)
                ) {
                    matchedPlan = candidate;
                    break;
                }
            }
        }
        const seg = matchedPlan ? matchedPlan.seg : selectSegment(raw, opts);
        const { start, length, gapCount } = seg;
        const insufficient = {
            ...meta,
            status: "insufficientSamples",
            gapCount,
            sampleCount: length,
            analysisRange: length ? { min: times[start], max: times[start + length - 1] } : null
        };
        if (length < MIN_FFT_SAMPLES) return insufficient;
        const end = start + length - 1;
        const measured = matchedPlan ? matchedPlan.measured : measureTiming(times, seg);
        if (!matchedPlan && sharedPlans && !raw.present && seg.allValid) {
            matchedPlan = { times, gaps: raw.gaps, prevAuto, seg, measured, resampleMap: null };
            sharedPlans.push(matchedPlan);
        }
        const { dt, timing, signalLen, resampledTruncated } = measured;
        if (signalLen < MIN_FFT_SAMPLES) {
            const tEnd = times[end];
            return {
                ...insufficient,
                sampleCount: signalLen,
                analysisRange: timing.resampled
                    ? { min: tEnd - (signalLen - 1) * dt, max: tEnd }
                    : { min: times[start], max: tEnd }
            };
        }
        const fftSize = selectSize(opts, name, signalLen, timing.sampleRateHz);
        const activeLen = Math.min(signalLen, fftSize);
        let active, base, analysisMin, analysisMax;
        if (!timing.resampled) {
            const srcStart = end - activeLen + 1;
            const rebased = rebaseRange(raw, srcStart, end);
            active = rebased.slice;
            base = rebased.base;
            analysisMin = times[srcStart];
            analysisMax = times[end];
        } else if (matchedPlan) {
            let rMap = matchedPlan.resampleMap;
            if (!rMap || rMap.activeLen !== activeLen) {
                rMap = buildResampleMap(times, start, end, dt, activeLen);
                matchedPlan.resampleMap = rMap;
            }
            const rebased = rebaseRange(raw, rMap.left, end);
            const src = rebased.slice;
            base = rebased.base;
            resampleScratch = ensureScratch(resampleScratch, activeLen);
            active = resampleScratch.subarray(0, activeLen);
            const { indices, alphas } = rMap;
            for (let i = 0; i < activeLen; i++) {
                const j = indices[i];
                const v0 = src[j];
                active[i] = v0 + alphas[i] * (src[j + 1] - v0);
            }
            analysisMin = rMap.tFirst;
            analysisMax = rMap.tEnd;
        } else {
            const tEnd = times[end];
            const tFirst = Math.max(times[start], tEnd - (activeLen - 1) * dt);
            const left = findResampleLeft(times, start, end, tFirst);
            const rebased = rebaseRange(raw, left, end);
            const src = rebased.slice;
            base = rebased.base;
            resampleScratch = ensureScratch(resampleScratch, activeLen);
            active = resampleScratch.subarray(0, activeLen);
            let cur = left;
            let t0 = times[cur],
                t1 = times[cur + 1];
            let v0 = src[0],
                v1 = src[1];
            let invSpan = 1 / (t1 - t0);
            let dv = v1 - v0;
            for (let i = 0; i < activeLen; i++) {
                const t = i === 0 ? tFirst : tEnd - (activeLen - 1 - i) * dt;
                if (t > t1 && cur + 1 < end) {
                    do {
                        cur++;
                    } while (cur + 1 < end && times[cur + 1] < t);
                    t0 = times[cur];
                    t1 = times[cur + 1];
                    v0 = src[cur - left];
                    v1 = src[cur + 1 - left];
                    invSpan = 1 / (t1 - t0);
                    dv = v1 - v0;
                }
                active[i] = v0 + (t - t0) * invSpan * dv;
            }
            analysisMin = tFirst;
            analysisMax = tEnd;
        }
        const magnitudes = spectrum(active, fftSize, window, removeDc, base);
        const df = timing.sampleRateHz / fftSize;
        return {
            ...meta,
            truncated: Boolean(raw.truncated || resampledTruncated),
            status: "ok",
            magnitudes,
            fftSize,
            sampleCount: activeLen,
            zeroPadded: activeLen < fftSize,
            ...timing,
            df,
            nyquistHz: timing.sampleRateHz / 2,
            analysisRange: { min: analysisMin, max: analysisMax },
            atTail: end === times.length - 1,
            gapCount,
            peaks: detectPeaks(magnitudes, df)
        };
    }

    function computeSeriesFft(raw, options) {
        return computeSeriesWithOpts(raw, normalizeFftOptions(options), null);
    }

    // Compute multiple channels sharing a timing/resampling plan whenever timestamps and gaps match.
    function createFftBatch(options) {
        const opts = normalizeFftOptions(options);
        const sharedPlans = [];
        return { compute: (raw) => computeSeriesWithOpts(raw, opts, sharedPlans) };
    }

    function computeBatchFft(channels, options) {
        const opts = normalizeFftOptions(options);
        const sharedPlans = channels.length > 1 ? [] : null;
        const results = new Array(channels.length);
        for (let i = 0; i < channels.length; i++) {
            results[i] = computeSeriesWithOpts(channels[i], opts, sharedPlans);
        }
        return results;
    }

    return {
        FFT_SIZES,
        WINDOWS,
        SOURCE_MODES,
        MAX_FFT_SERIES,
        MAX_FFT_POINTS,
        AUTO_MAX_SIZE,
        MIN_FFT_SAMPLES,
        LIVE_HOLD_MS,
        DB_FLOOR,
        isScalarFftItem,
        normalizeFftOptions,
        fftReadLimit,
        validateFftRange,
        toDb,
        scaleAmplitude,
        detectPeaks,
        packChannelForTransfer,
        computeSeriesFft,
        computeBatchFft,
        createFftBatch
    };
});
