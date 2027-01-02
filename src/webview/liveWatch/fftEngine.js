"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory(require("./fftKernel"));
    else root.EmberProbeFftEngine = factory(root.EmberProbeFftKernel);
})(globalThis, function (kernel) {
    const {
        WINDOWS,
        WINDOW_ENBW,
        WINDOW_LOBE_HALF_WIDTH,
        DB_FLOOR,
        MIN_DB_FLOOR,
        ensureScratch,
        spectrum,
        welchSpectrum,
        detectPeaks,
        toDb,
        dynamicDbFloor,
        scaleAmplitude,
        psdBandwidthHz
    } = kernel;

    const FFT_SIZES = Object.freeze(["auto", 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536]);
    const SOURCE_MODES = Object.freeze(["viewport", "latest"]);
    const MAX_FFT_SERIES = 8,
        MAX_FFT_POINTS = 65536,
        MIN_FFT_SAMPLES = 16,
        LIVE_HOLD_MS = 500,
        AUTO_MAX_SIZE = 16384,
        DIRECT_VALUE_TYPES = new Set(["u8", "i8", "u16", "i16", "u32", "i32", "f32", "f64"]);

    let stepsScratch = new Float64Array(0);
    const cadenceScratch = new Float64Array(63);
    const shortCadence = cadenceScratch.subarray(0, MIN_FFT_SAMPLES - 1);
    let tickCounts;
    let rebaseScratch = new Float64Array(0);
    let resampleScratch = new Float64Array(0);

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
        if (raw.welch !== undefined && typeof raw.welch !== "boolean") invalid("welch");
        if (raw.welch) options.welch = true;
        if (raw.welchTarget !== undefined) {
            if (!options.welch || !Number.isInteger(raw.welchTarget) || raw.welchTarget < 2 || raw.welchTarget > 64)
                invalid("welchTarget");
            options.welchTarget = raw.welchTarget;
        }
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

    function fftReadLimit({ fftSize, maxPoints, sourceMode = "viewport", autoSizes = undefined, welch = false }) {
        if (fftSize === "auto") {
            if (!autoSizes) return maxPoints;
            if (sourceMode === "viewport") return Math.min(maxPoints, AUTO_MAX_SIZE * 2);
            const largest = autoSizes.length ? Math.max(...autoSizes.map(([, size]) => size)) : AUTO_MAX_SIZE;
            return Math.min(maxPoints, Math.max(256, 2 * largest));
        }
        if (welch) return maxPoints;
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

    function selectSize(
        { fftSize, sourceMode = "viewport", autoSizes = undefined, welch = false, welchTarget = 4 },
        name,
        length,
        sampleRateHz
    ) {
        if (typeof fftSize === "number") return fftSize;
        if (!autoSizes) {
            if (welch) {
                const ideal = Math.floor((2 * length) / (welchTarget + 1));
                if (ideal >= 256) return Math.min(MAX_FFT_POINTS, 2 ** Math.floor(Math.log2(ideal)));
                if (length >= 384) return 256;
            }
            return pickViewportPow2(length, MAX_FFT_POINTS);
        }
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
            const step = validStep(i);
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
            maxStep,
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

    // Sparse omissions can leave both outer percentiles unchanged. Only infer missing
    // ticks when the entire selected run agrees with one clock, including the long steps.
    function missingTicks(times, start, end, period) {
        let missing = 0;
        for (let i = start + 1; i <= end; i++) {
            const ratio = (times[i] - times[i - 1]) / period;
            const ticks = Math.round(ratio);
            if (ticks < 1 || Math.abs(ratio - ticks) > 0.05) return 0;
            missing += ticks - 1;
        }
        return missing;
    }

    function measureTiming(times, seg) {
        const { start, length, reused } = seg;
        const end = start + length - 1;
        const n = length - 1;
        const meanDt = (times[end] - times[start]) / n;
        let p50, p05, p95, uniform, exactUniform;
        let maxStep = seg.maxStep;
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
            let minStep = Infinity;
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
        let sparseSpike = !uniform && maxStep >= p50 * 1.8 && p95 < p50 * 1.8;
        // A reused slice can share its upper bound with runs on the other side of an explicit gap.
        if (sparseSpike && reused && seg.gapCount) {
            const off = seg.stepsOffset;
            sparseSpike = stepsScratch.subarray(off, off + n).some((step) => step >= p50 * 1.8);
        }
        const missing = sparseSpike ? missingTicks(times, start, end, p50) : 0;
        const dt = missing ? (times[end] - times[start]) / (n + missing) : uniform || droppedTickClock ? p50 : meanDt;
        const jitterRatio = (p95 - p05) / dt;
        const timing = {
            sampleRateHz: 1000 / dt,
            jitterRatio,
            highJitter: jitterRatio > 0.5,
            resampled: sparseSpike || jitterRatio > 0.02
        };
        if (!timing.resampled) return { dt, timing, signalLen: length, resampledTruncated: false };
        // Anchor the grid at the newest sample, including when the grid exceeds the point budget.
        const rawCount = droppedTickClock ? 1 + Math.floor((times[end] - times[start]) / dt) : length + missing;
        return {
            dt,
            timing,
            signalLen: Math.min(MAX_FFT_POINTS, rawCount),
            resampledTruncated: rawCount > MAX_FFT_POINTS
        };
    }

    // Both Hermite paths need small residuals before applying the interpolation weights.
    // Raw values may be a read-only view into a history block shared by several queries.
    function interpolationValues(slice, removeDc) {
        if (!removeDc || slice[0] === 0) return slice;
        const origin = slice[0];
        rebaseScratch = ensureScratch(rebaseScratch, slice.length);
        for (let i = 0; i < slice.length; i++) rebaseScratch[i] = slice[i] - origin;
        return rebaseScratch.subarray(0, slice.length);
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

    // Ratio-capped 4-point non-uniform Cubic Hermite tangent weights on [times[cur], times[cur + 1]].
    // Uses 3-point parabolic tangents when adjacent intervals are within 3x of h, falling back to
    // bounded chord slopes across clustered USB bursts so derivatives never blow up.
    function hermiteTangentCoeffs(times, start, end, cur, h, out) {
        let a = 0,
            b = 1;
        if (cur > start) {
            const hL = times[cur] - times[cur - 1];
            if (hL > 0) {
                if (h <= 3 * hL) {
                    const wL = h / (hL + h);
                    a = (wL * h) / hL;
                    b = 1 - wL;
                } else {
                    a = b = h / (hL + h);
                }
            }
        }
        let c = 1,
            e = 0;
        if (cur + 1 < end) {
            const hR = times[cur + 2] - times[cur + 1];
            if (hR > 0) {
                if (h <= 3 * hR) {
                    const wR = h / (h + hR);
                    e = (wR * h) / hR;
                    c = 1 - wR;
                } else {
                    c = e = h / (h + hR);
                }
            }
        }
        out[0] = a;
        out[1] = b;
        out[2] = c;
        out[3] = e;
    }

    const hermiteCoeffScratch = new Float64Array(4);

    function buildResampleMap(times, start, end, dt, activeLen) {
        const tEnd = times[end];
        const tFirst = Math.max(times[start], tEnd - (activeLen - 1) * dt);
        const left = findResampleLeft(times, start, end, tFirst);
        const srcLeft = Math.max(start, left - 1);
        const indices = new Uint32Array(activeLen);
        const weights = new Float64Array(activeLen * 4);
        let cur = left;
        let t0 = times[cur],
            t1 = times[cur + 1];
        let h = t1 - t0;
        let invSpan = 1 / h;
        hermiteTangentCoeffs(times, start, end, cur, h, hermiteCoeffScratch);
        let a = hermiteCoeffScratch[0],
            b = hermiteCoeffScratch[1],
            c = hermiteCoeffScratch[2],
            e = hermiteCoeffScratch[3];
        for (let i = 0, wi = 0; i < activeLen; i++, wi += 4) {
            const t = i === 0 ? tFirst : tEnd - (activeLen - 1 - i) * dt;
            if (t > t1 && cur + 1 < end) {
                do {
                    cur++;
                } while (cur + 1 < end && times[cur + 1] < t);
                t0 = times[cur];
                t1 = times[cur + 1];
                h = t1 - t0;
                invSpan = 1 / h;
                hermiteTangentCoeffs(times, start, end, cur, h, hermiteCoeffScratch);
                a = hermiteCoeffScratch[0];
                b = hermiteCoeffScratch[1];
                c = hermiteCoeffScratch[2];
                e = hermiteCoeffScratch[3];
            }
            const u = (t - t0) * invSpan;
            const u2 = u * u;
            const u3 = u2 * u;
            const h00 = 2 * u3 - 3 * u2 + 1;
            const h10 = u3 - 2 * u2 + u;
            const h01 = -2 * u3 + 3 * u2;
            const h11 = u3 - u2;
            indices[i] = cur - srcLeft;
            weights[wi] = -h10 * a;
            weights[wi + 1] = h00 + h10 * (a - b) - h11 * c;
            weights[wi + 2] = h01 + h10 * b + h11 * (c - e);
            weights[wi + 3] = h11 * e;
        }
        return { srcLeft, tFirst, tEnd, activeLen, indices, weights };
    }

    function resampleSingleHermite(times, src, start, end, left, srcLeft, dt, tFirst, tEnd, activeLen, active) {
        const lastSrc = src.length - 1;
        let cur = left;
        let t0 = times[cur],
            t1 = times[cur + 1];
        let h = t1 - t0;
        let invSpan = 1 / h;
        hermiteTangentCoeffs(times, start, end, cur, h, hermiteCoeffScratch);
        let a = hermiteCoeffScratch[0],
            b = hermiteCoeffScratch[1],
            c = hermiteCoeffScratch[2],
            e = hermiteCoeffScratch[3];
        let j = cur - srcLeft;
        let v0 = src[j > 0 ? j - 1 : 0],
            v1 = src[j],
            v2 = src[j + 1],
            v3 = src[j + 2 <= lastSrc ? j + 2 : lastSrc];
        for (let i = 0; i < activeLen; i++) {
            const t = i === 0 ? tFirst : tEnd - (activeLen - 1 - i) * dt;
            if (t > t1 && cur + 1 < end) {
                do {
                    cur++;
                } while (cur + 1 < end && times[cur + 1] < t);
                t0 = times[cur];
                t1 = times[cur + 1];
                h = t1 - t0;
                invSpan = 1 / h;
                hermiteTangentCoeffs(times, start, end, cur, h, hermiteCoeffScratch);
                a = hermiteCoeffScratch[0];
                b = hermiteCoeffScratch[1];
                c = hermiteCoeffScratch[2];
                e = hermiteCoeffScratch[3];
                j = cur - srcLeft;
                v0 = src[j > 0 ? j - 1 : 0];
                v1 = src[j];
                v2 = src[j + 1];
                v3 = src[j + 2 <= lastSrc ? j + 2 : lastSrc];
            }
            const u = (t - t0) * invSpan;
            const u2 = u * u;
            const u3 = u2 * u;
            const h00 = 2 * u3 - 3 * u2 + 1;
            const h10 = u3 - 2 * u2 + u;
            const h01 = -2 * u3 + 3 * u2;
            const h11 = u3 - u2;
            const w0 = -h10 * a;
            const w1 = h00 + h10 * (a - b) - h11 * c;
            const w2 = h01 + h10 * b + h11 * (c - e);
            const w3 = h11 * e;
            active[i] = w0 * v0 + w1 * v1 + w2 * v2 + w3 * v3;
        }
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
        const hop = fftSize >> 1;
        const welchSegments =
            opts.welch && signalLen > fftSize && hop > 0 ? Math.floor((signalLen - fftSize) / hop) + 1 : 1;
        const useWelch = welchSegments >= 2;
        const activeLen = useWelch ? fftSize + (welchSegments - 1) * hop : Math.min(signalLen, fftSize);
        let active, base, analysisMin, analysisMax;
        let interpOrigin = 0;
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
            const rebased = rebaseRange(raw, rMap.srcLeft, end);
            interpOrigin = removeDc && rebased.slice.length ? rebased.slice[0] : 0;
            const src = interpolationValues(rebased.slice, removeDc);
            base = rebased.base;
            resampleScratch = ensureScratch(resampleScratch, activeLen);
            active = resampleScratch.subarray(0, activeLen);
            const { indices, weights } = rMap;
            const lastSrc = src.length - 1;
            for (let i = 0, wi = 0; i < activeLen; i++, wi += 4) {
                const j = indices[i];
                const j0 = j > 0 ? j - 1 : 0;
                const j3 = j + 2 <= lastSrc ? j + 2 : lastSrc;
                active[i] =
                    weights[wi] * src[j0] +
                    weights[wi + 1] * src[j] +
                    weights[wi + 2] * src[j + 1] +
                    weights[wi + 3] * src[j3];
            }
            analysisMin = rMap.tFirst;
            analysisMax = rMap.tEnd;
        } else {
            const tEnd = times[end];
            const tFirst = Math.max(times[start], tEnd - (activeLen - 1) * dt);
            const left = findResampleLeft(times, start, end, tFirst);
            const srcLeft = Math.max(start, left - 1);
            const rebased = rebaseRange(raw, srcLeft, end);
            interpOrigin = removeDc && rebased.slice.length ? rebased.slice[0] : 0;
            const src = interpolationValues(rebased.slice, removeDc);
            base = rebased.base;
            resampleScratch = ensureScratch(resampleScratch, activeLen);
            active = resampleScratch.subarray(0, activeLen);
            resampleSingleHermite(times, src, start, end, left, srcLeft, dt, tFirst, tEnd, activeLen, active);
            analysisMin = tFirst;
            analysisMax = tEnd;
        }
        let activeSum = 0;
        let activeScale = 0;
        let acScale = 0;
        const activeFirst = active.length ? active[0] : 0;
        for (let i = 0; i < active.length; i++) {
            const v = active[i];
            const delta = v - activeFirst;
            activeSum += delta;
            const av = Math.abs(v);
            if (av > activeScale) activeScale = av;
            const ad = Math.abs(delta);
            if (ad > acScale) acScale = ad;
        }
        const dc = base + interpOrigin + (active.length ? activeFirst + activeSum / active.length : 0);
        const noiseFloor =
            acScale === 0
                ? activeScale * 1e-12
                : timing.resampled && !removeDc && acScale <= 16 * Number.EPSILON * activeScale
                  ? 32 * Number.EPSILON * activeScale
                  : acScale * 1e-12;
        const magnitudes = useWelch
            ? welchSpectrum(active, fftSize, window, removeDc, base, welchSegments, hop)
            : spectrum(active, fftSize, window, removeDc, base);
        const df = timing.sampleRateHz / fftSize;
        const zeroPadded = !useWelch && activeLen < fftSize;
        const zeroPadRatio = useWelch ? 1 : fftSize / activeLen;
        return {
            ...meta,
            truncated: Boolean(raw.truncated || resampledTruncated),
            status: "ok",
            magnitudes,
            dc,
            fftSize,
            sampleCount: activeLen,
            zeroPadded,
            ...(useWelch ? { welchSegments } : {}),
            ...timing,
            df,
            nyquistHz: timing.sampleRateHz / 2,
            analysisRange: { min: analysisMin, max: analysisMax },
            atTail: end === times.length - 1,
            gapCount,
            peaks: detectPeaks(magnitudes, df, 3, { window, zeroPadRatio, noiseFloor })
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
        WINDOW_ENBW,
        WINDOW_LOBE_HALF_WIDTH,
        SOURCE_MODES,
        MAX_FFT_SERIES,
        MAX_FFT_POINTS,
        AUTO_MAX_SIZE,
        MIN_FFT_SAMPLES,
        LIVE_HOLD_MS,
        DB_FLOOR,
        MIN_DB_FLOOR,
        isScalarFftItem,
        normalizeFftOptions,
        fftReadLimit,
        validateFftRange,
        toDb,
        dynamicDbFloor,
        scaleAmplitude,
        psdBandwidthHz,
        detectPeaks,
        packChannelForTransfer,
        computeSeriesFft,
        computeBatchFft,
        createFftBatch
    };
});
