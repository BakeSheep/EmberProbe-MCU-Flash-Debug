"use strict";
const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const {
    computeSeriesFft,
    computeBatchFft,
    createFftBatch,
    packChannelForTransfer,
    detectPeaks,
    WINDOWS,
    WINDOW_ENBW,
    MIN_DB_FLOOR,
    normalizeFftOptions,
    fftReadLimit,
    toDb,
    dynamicDbFloor,
    scaleAmplitude,
    psdBandwidthHz
} = require("../src/webview/liveWatch/fftEngine");
const fftAnalysis = require("../src/webview/liveWatch/fftAnalysis");

function wave(length = 1024, step = 1, fn = (t) => 3 * Math.sin((2 * Math.PI * t) / 32)) {
    const times = Float64Array.from({ length }, (_, i) => i * step);
    return { name: "x", item: { type: "f64" }, times, values: times.map(fn), present: new Uint8Array(length).fill(1) };
}

for (const window of WINDOWS) {
    scenario(window + " preserves peak amplitude and frequency", () => {
        const result = computeSeriesFft(wave(), { window });
        assert.strictEqual(result.status, "ok");
        assert.ok(Math.abs(result.peaks[0].freqHz - 31.25) < result.df);
        assert.ok(Math.abs(result.peaks[0].amplitude - 3) < 0.03);
        assert.strictEqual(result.nyquistHz, 500);
    });
}

scenario("Three separated tones rank by peak amplitude", () => {
    const raw = wave(1024, 1, (t) =>
        [63, 11, 215].reduce((v, k, i) => v + (3 - i) * Math.cos((2 * Math.PI * k * t) / 1024), 0)
    );
    const { peaks } = computeSeriesFft(raw);
    assert.deepStrictEqual(
        peaks.map((p) => p.bin),
        [63, 11, 215]
    );
    const padded = computeSeriesFft(raw, { fftSize: 4096 });
    for (const a of padded.peaks) for (const b of padded.peaks) if (a !== b) assert.ok(Math.abs(a.bin - b.bin) >= 2);
});

scenario("Rectangular Parseval identity includes unscaled DC and Nyquist", () => {
    const raw = wave(512, 1, (t) => 4 + 2 * (-1) ** t + Math.sin(t));
    const { magnitudes } = computeSeriesFft(raw, { window: "rect", removeDc: false });
    const power = magnitudes.reduce((sum, a, k) => sum + a * a * (k === 0 || k === 256 ? 1 : 0.5), 0);
    assert.ok(Math.abs(power - raw.values.reduce((sum, v) => sum + v * v, 0) / 512) < 1e-10);
    const constant = wave(64, 1, () => 7);
    assert.strictEqual(computeSeriesFft(constant, { removeDc: false }).magnitudes[0], 7);
    assert.deepStrictEqual(computeSeriesFft(constant).peaks, []);
});

scenario("Window gain and DC subtraction use active samples before padding", () => {
    const raw = wave(96, 1, (t) => 12 + 3 * Math.sin((2 * Math.PI * t) / 32));
    const padded = computeSeriesFft(raw, { fftSize: 512 });
    assert.strictEqual(padded.zeroPadded, true);
    assert.strictEqual(padded.sampleCount, 96);
    assert.ok(Math.abs(padded.magnitudes[16] - 3) < 1e-9);
    assert.ok(padded.magnitudes[0] < 1e-9);
    assert.deepStrictEqual(computeSeriesFft(raw).analysisRange, { min: 32, max: 95 });
});

scenario("Removing a large representable offset preserves tones including the first bin", () => {
    const base = 1760000000000123;
    const constant = wave(1024, 1, () => base);
    constant.item.type = "u64";
    assert.deepStrictEqual(computeSeriesFft(constant).peaks, []);
    assert.deepStrictEqual(
        computeSeriesFft(
            wave(65536, 1, () => 1e12 + 0.1),
            { fftSize: 65536 }
        ).peaks,
        []
    );
    for (const window of WINDOWS) {
        const raw = wave(1024, 1, (i) => base + [0, 1, 0, -1][i % 4]);
        raw.item.type = "u64";
        const result = computeSeriesFft(raw, { window });
        assert.equal(result.peaks[0].freqHz, 250);
        assert(Math.abs(result.peaks[0].amplitude - 1) < 1e-12);
    }
    const slow = wave(1024, 1, (i) => Math.round(32 * Math.sin((2 * Math.PI * i) / 1024)));
    const shifted = { ...slow, values: slow.values.map((v) => v + base) };
    const result = computeSeriesFft(shifted);
    assert.equal(result.peaks[0].bin, 1);
    assert.deepStrictEqual(result.magnitudes, computeSeriesFft(slow).magnitudes);
});

scenario("Sparse missing ticks below the gap threshold are resampled even with equal timing percentiles", () => {
    for (const lost of [0, 1, 2, 8]) {
        const raw = wave();
        raw.times = raw.times.map((t) => (t >= 512 ? t + lost : t));
        raw.values = raw.times.map((t) => [0, 1, 0, -1][t % 4]);
        const result = computeSeriesFft(raw, { fftSize: 1024 });
        assert.equal(result.resampled, lost === 1 || lost === 2);
        assert.equal(result.gapCount, lost === 8 ? 1 : 0);
        assert.equal(result.sampleCount, lost === 8 ? 512 : 1024);
        assert.equal(result.sampleRateHz, 1000);
        assert.equal(result.peaks[0].bin, 256);
        // Interpolating two missing samples can shift the sub-bin estimate slightly.
        assert(Math.abs(result.peaks[0].freqHz - 250) < result.df * 1e-4);
        assert(Math.abs(result.peaks[0].amplitude - 1) < 0.01);
        assert.deepStrictEqual(result.analysisRange, { min: lost === 8 ? 520 : lost, max: 1023 + lost });
    }
});

scenario("Sparse ticks preserve small tones on a large offset in both Hermite paths", () => {
    const raw = wave();
    delete raw.present;
    raw.times = raw.times.map((t) => (t >= 512 ? t + 2 : t));
    raw.values = raw.times.map((t) => [0, 1, 0, -1][t % 4]);
    const shifted = { ...raw, name: "shifted", values: raw.values.map((v) => v + 1760000000000123) };
    const original = shifted.values.slice();
    const opts = { fftSize: 1024 };
    const reference = computeSeriesFft(raw, opts);
    const batch = computeBatchFft([raw, shifted], opts);
    assert(reference.resampled);
    assert.deepStrictEqual(computeSeriesFft(shifted, opts).magnitudes, reference.magnitudes);
    assert.deepStrictEqual(batch[1].magnitudes, reference.magnitudes);
    assert.deepStrictEqual(shifted.values, original);
});

scenario("Sparse ticks outside the selected run do not force resampling across explicit gaps", () => {
    const raw = wave();
    raw.times = raw.times.map((t) => (t >= 128 ? t + 1 : t));
    raw.gaps = Uint32Array.of(256);
    const result = computeSeriesFft(raw, { fftSize: 1024 });
    assert.equal(result.sampleCount, 768);
    assert.equal(result.resampled, false);
});

scenario("An isolated fractional stall uses the elapsed time without inventing whole ticks", () => {
    const raw = wave();
    raw.times = raw.times.map((t) => (t >= 512 ? t + 1.25 : t));
    raw.values = raw.times.map((t) => Math.sin((2 * Math.PI * t) / 32));
    const result = computeSeriesFft(raw);
    assert(result.resampled);
    assert.equal(result.sampleCount, 1024);
    assert.equal(result.sampleRateHz, 1000 / (1024.25 / 1023));
    assert(Math.abs(result.peaks[0].amplitude - 1) < 0.01);
});

scenario("Only jittered samples use interpolation", () => {
    for (const delta of [0.005, 0.1, 0.35]) {
        const raw = wave();
        raw.times = raw.times.map((t, i) => t + (i % 4 === 1 ? delta : 0));
        raw.values = raw.times.map((t) => Math.sin((2 * Math.PI * t) / 32));
        const result = computeSeriesFft(raw);
        assert.strictEqual(result.resampled, delta > 0.01);
        assert.strictEqual(result.highJitter, delta > 0.25);
        assert.ok(Math.abs(result.peaks[0].freqHz - 31.25) < result.df);
    }
});

scenario("Gap indices, absent samples, clock resets and implicit jumps isolate the latest usable run", () => {
    for (const step of [0.01, 10]) {
        const raw = wave(128, step);
        raw.gaps = Uint32Array.of(40, 120);
        raw.present[50] = 0;
        raw.times = raw.times.map((t, i) => t + (i >= 90 ? 10 * step : 0));
        raw.times[65] = raw.times[64];
        const result = computeSeriesFft(raw, { fftSize: 256 });
        assert.strictEqual(result.gapCount, 5);
        assert.strictEqual(result.sampleCount, 30);
        assert.deepStrictEqual(result.analysisRange, { min: raw.times[90], max: raw.times[119] });
    }
});

scenario("FFT follows sustained rate changes in restored history including explicit restart gaps", () => {
    for (const [before, after] of [
        [200, 30],
        [30, 200],
        [5000, 100],
        [50, 100]
    ]) {
        for (const restart of [false, true]) {
            const raw = wave(1060);
            raw.times = raw.times.map((i) =>
                i < 1000 ? (i * 1000) / before : 999000 / before + (restart ? 1500 : 0) + ((i - 999) * 1000) / after
            );
            if (restart) raw.gaps = [1000];
            for (const options of [{}, { autoSizes: [] }, { fftSize: 256 }]) {
                const r = computeSeriesFft(raw, options);
                assert.strictEqual(r.status, "ok");
                assert(Math.abs(r.sampleRateHz - after) < 1e-6);
                assert.strictEqual(r.analysisRange.max, raw.times.at(-1));
                assert(r.analysisRange.min >= raw.times[999]);
                assert(r.gapCount >= 1);
            }
        }
    }
});

scenario("Clustered sub-ms probe stalls cannot masquerade as a new sampling rate", () => {
    for (const factor of [3, 0.4]) {
        const raw = wave(32768);
        let t = 0;
        const start = raw.times.length - 15 - 8 - 2 - 9;
        raw.times = raw.times.map((i) => {
            const k = i - start;
            const transient = (k >= 0 && k < 9) || (k >= 11 && k < 19);
            return (t += 0.65 * (transient ? factor : 1));
        });
        const result = computeSeriesFft(raw, { autoSizes: [["x", 16384]] });
        assert.equal(result.sampleCount, 16384);
        assert.equal(result.gapCount, 0);
        assert.equal(result.analysisRange.max, raw.times.at(-1));
        // A sustained rate change at the same location still starts a fresh window.
        raw.times = raw.times.map((_, i) => (i < start + 19 ? i * factor : (start + 18) * factor + i - start - 18));
        const changed = computeSeriesFft(raw, { autoSizes: [["x", 16384]] });
        assert.equal(changed.sampleCount, 16);
        assert(Math.abs(changed.sampleRateHz - 1000) < 1e-6);
    }
});

scenario("A short broken tail cannot revive the pre-change sampling rate", () => {
    for (const cause of ["missing", "gap", "repeated timestamp"]) {
        const raw = wave(1060);
        raw.times = raw.times.map((i) => Math.min(i, 999) * 5 + Math.max(0, i - 999) * 33);
        if (cause === "missing") raw.values[1055] = NaN;
        else if (cause === "gap") raw.gaps = [1055];
        else raw.times[1055] = raw.times[1054];
        const result = computeSeriesFft(raw, { autoSizes: [] });
        assert.equal(result.sampleRateHz, 1000 / 33, cause);
        assert.equal(result.analysisRange.max, raw.times[1054], cause);
    }
});

scenario("A short tail fluctuation cannot turn a distant rate drift into a cut", () => {
    const raw = wave(16384);
    let t = 0;
    raw.times = raw.times.map((i) => (t += i < 15000 ? 0.625 : i < 16369 ? 0.8125 : 1.125));
    const result = computeSeriesFft(raw, { autoSizes: [["x", 16384]] });
    assert.equal(result.gapCount, 0);
    assert.equal(result.sampleCount, 16384);
    assert.equal(result.analysisRange.max, t);
});

scenario("Live FFT expires pre-gap runs in sample time without bridging gaps or changing historical selection", () => {
    const raw = wave(16384 + 800);
    raw.gaps = Uint32Array.of(16384, 16600, 16800, 17000);
    for (const options of [{ autoSizes: [["x", 16384]] }, { fftSize: 16384, live: true }]) {
        const result = computeSeriesFft(raw, options);
        assert.equal(result.status, "ok");
        assert.equal(result.analysisRange.max, raw.times.at(-1));
        assert(result.analysisRange.min >= 17000);
        assert.equal(result.gapCount, 4);
        const short = wave(16384 + 500);
        short.gaps = [16384];
        assert.equal(computeSeriesFft(short, options).analysisRange.max, 16383);
        const broken = wave(16384 + 501);
        broken.present.fill(0, 16384);
        assert.equal(computeSeriesFft(broken, options).status, "insufficientSamples");
    }
    assert.equal(computeSeriesFft(raw, { fftSize: 16384 }).analysisRange.max, 16383);
    assert.equal(computeSeriesFft(raw).analysisRange.max, 16383);
});

scenario("Live auto keeps the longest fresh window through high-rate gaps without cascading downshifts", () => {
    const raw = wave(21840, 1 / 32);
    raw.gaps = [16384, 20480, 21504, 21760, 21824];
    for (const sourceMode of ["viewport", "latest"]) {
        for (const autoSizes of [[], [["x", 16384]], [["x", 256]]]) {
            const result = computeSeriesFft(raw, { sourceMode, autoSizes });
            assert.equal(result.fftSize, 16384);
            assert.equal(result.sampleCount, 16384);
            assert.deepStrictEqual(result.analysisRange, { min: 0, max: raw.times[16383] });
            assert.equal(result.atTail, false);
        }
    }
    const recovering = wave(16384 + 15000, 1 / 32);
    recovering.gaps = [16384];
    const first = computeSeriesFft(recovering, { autoSizes: [] });
    assert.equal(first.fftSize, 16384, "a close runner-up must not halve the first transform");
    assert.equal(first.atTail, false);
    const next = computeSeriesFft(recovering, { autoSizes: [["x", 16384]] });
    assert.equal(next.fftSize, 16384);
    assert.equal(next.sampleCount, 15000);
    assert.equal(next.atTail, true);
    assert.equal(next.analysisRange.min, 512);
    const implicit = wave(16384 + 4096, 1 / 32);
    implicit.times = implicit.times.map((t, i) => (i < 16384 ? t : t + 1));
    const held = computeSeriesFft(implicit, { autoSizes: [["x", 16384]] });
    assert.equal(held.sampleCount, 16384);
    assert.equal(held.gapCount, 1);
    assert.equal(held.atTail, false);
});

scenario("Exact unsigned integer text preserves AC below Number precision", () => {
    const raw = wave(1024, 1, (t) => Math.round(100 * Math.sin((2 * Math.PI * t) / 32)));
    raw.item.type = "u64";
    raw.texts = Array.from(raw.values, (v, i) => [i, String(18446744073709550000n + BigInt(v))]);
    raw.values.fill(Number(18446744073709550000n));
    const { peaks } = computeSeriesFft(raw);
    assert.strictEqual(peaks[0].bin, 32);
    assert.ok(Math.abs(peaks[0].amplitude - 100) < 1);
});

scenario("Empty, missing, short and unsupported channels", () => {
    assert.strictEqual(computeSeriesFft(wave(0)).status, "noData");
    for (const key of ["isComposite", "isPointer"])
        assert.strictEqual(computeSeriesFft({ item: { type: "u32", [key]: true } }).status, "unsupportedType");
    const raw = wave(15);
    assert.strictEqual(computeSeriesFft(raw).status, "insufficientSamples");
    raw.gaps = [7, 8];
    assert.deepStrictEqual(computeSeriesFft(raw).analysisRange, { min: 8, max: 14 });
    raw.values.fill(NaN);
    assert.strictEqual(computeSeriesFft(raw).sampleCount, 0);
    raw.present.fill(0);
    assert.strictEqual(computeSeriesFft(raw).status, "insufficientSamples");
});

scenario("Display scaling and bounded options", () => {
    for (const value of [0, -1, NaN, Infinity, 1e-9]) assert.strictEqual(toDb(value), -120);
    assert.strictEqual(toDb(10), 20);
    assert.strictEqual(toDb(0, -80), -80);
    assert.strictEqual(scaleAmplitude(2, -3, true), 6 / Math.SQRT2);
    assert.strictEqual(scaleAmplitude(2, -3, true, true), 6);
    for (const gain of [0, Infinity, NaN]) assert.strictEqual(scaleAmplitude(2, gain), 0);
    assert.deepStrictEqual(normalizeFftOptions(), {
        fftSize: "auto",
        window: "hann",
        removeDc: true,
        sourceMode: "viewport",
        maxPoints: 65536
    });
    for (const options of [
        null,
        [],
        { fftSize: 128 },
        { live: "true" },
        { autoSizes: null },
        { autoSizes: [["x", 24]] },
        { autoSizes: [["x", 32768]] },
        { autoSizes: Array(9).fill(["x", 16]) },
        { fftSize: 256, autoSizes: [] },
        { window: "bad" },
        { removeDc: 1 },
        { sourceMode: "all" },
        { maxPoints: 0 },
        { maxPoints: 65537 },
        { maxPoints: 1.5 }
    ])
        assert.throws(() => normalizeFftOptions(options), { code: "CHART_FFT_INVALID" });
});

scenario("A mean-step grid keeps all 16 valid samples despite division rounding", () => {
    const raw = wave(16);
    raw.times = raw.times.map((i) => Math.round((i * 23) / 15));
    const result = computeSeriesFft(raw);
    assert.equal(result.status, "ok");
    assert(result.resampled);
    assert.equal(result.sampleCount, 16);
    assert.deepStrictEqual(result.analysisRange, { min: 0, max: 23 });
});

scenario("Resampling reports a clipped uniform grid even when raw input fits", () => {
    const raw = wave(60000);
    raw.times = raw.times.map((t) => t + Math.floor(t / 4));
    const result = computeSeriesFft(raw);
    assert(result.resampled && result.truncated);
    assert.equal(result.sampleCount, 65536);
});

scenario("fftAnalysis generates clean linear, log and dB ticks and period formats", () => {
    assert.strictEqual(fftAnalysis.formatFrequency(2500000), "2.5 MHz");
    assert.strictEqual(fftAnalysis.formatFrequency(1500), "1.5 kHz");
    assert.strictEqual(fftAnalysis.formatFrequency(62.5), "62.5 Hz");
    assert.strictEqual(fftAnalysis.formatFrequency(NaN), "—");
    assert.strictEqual(fftAnalysis.formatPeriod(null), "—");
    assert.strictEqual(fftAnalysis.formatPeriod(2), "2 s");
    assert.strictEqual(fftAnalysis.formatPeriod(0.016), "16 ms");
    assert.strictEqual(fftAnalysis.formatPeriod(0.00025), "250 µs");
    assert.strictEqual(fftAnalysis.formatPeriod(5e-8), "50 ns");
    assert.strictEqual(fftAnalysis.formatDeltaDb(3.5), "+3.5 dB");
    assert.strictEqual(fftAnalysis.formatDeltaDb(-6), "-6 dB");
    const lin = fftAnalysis.linearTicks(0, 500, 6);
    assert.deepStrictEqual(
        lin.map((t) => t.value),
        [0, 100, 200, 300, 400, 500]
    );
    const db = fftAnalysis.dbTicks(-120, 0, 6);
    assert.deepStrictEqual(
        db.map((t) => t.value),
        [-120, -100, -80, -60, -40, -20, 0]
    );
    const snapped = fftAnalysis.snapDbAutoRange(-93, -2, -120);
    assert.strictEqual(Math.abs(snapped.min % 10), 0);
    assert.strictEqual(Math.abs(snapped.max % 10), 0);
    assert(snapped.max >= 0 && snapped.min <= -93);
    assert.deepStrictEqual(fftAnalysis.snapDbAutoRange(1, -1, -120), { min: -120, max: 0 });
    const logWide = fftAnalysis.logTicks(Math.log10(1), Math.log10(1000), 600);
    const majorVals = logWide.filter((t) => t.major).map((t) => t.value);
    assert.deepStrictEqual(majorVals, [1, 10, 100, 1000]);
    assert(logWide.some((t) => !t.major && t.showLabel && t.value === 20));
    const logNarrow = fftAnalysis.logTicks(Math.log10(50), Math.log10(65), 400);
    assert(logNarrow.length >= 2 && logNarrow.every((t) => t.value >= 50 && t.value <= 65));
});

scenario("fftAnalysis pixel-column decimation preserves narrow spectral peaks", () => {
    const mags = new Float64Array(4000).fill(0.01);
    mags[1234] = 5.0;
    const pts = fftAnalysis.decimateSpectrum(
        0,
        mags.length - 1,
        (i) => i,
        (i) => mags[i],
        (x) => 64 + (x / 4000) * 200,
        (y) => 200 - y * 30,
        64,
        200
    );
    assert(pts.length < 900, "decimates to O(plotWidth)");
    assert(
        pts.some((p) => Math.abs(p.y - (200 - 5.0 * 30)) < 1e-6),
        "exact peak y is preserved"
    );
    const small = fftAnalysis.decimateSpectrum(
        0,
        10,
        (i) => i,
        (i) => i,
        (x) => x * 10,
        (y) => 100 - y,
        0,
        200
    );
    assert.strictEqual(small.length, 11);
});

scenario("fftAnalysis accumulator handles power EMA, peak hold, decay and reset", () => {
    let now = 1000;
    const acc = fftAnalysis.createTraceAccumulator({ now: () => now });
    const make = (amp) => ({
        name: "ch",
        status: "ok",
        fftSize: 64,
        df: 10,
        window: "hann",
        removeDc: true,
        magnitudes: Float64Array.from([0, amp, 0, 0]),
        peaks: [{ bin: 1, freqHz: 10, amplitude: amp }]
    });
    const first = acc.update([make(4)], { averageCount: 4, peakHoldMode: "hold" })[0];
    assert.strictEqual(first.displayMagnitudes[1], 4);
    assert.strictEqual(first.peakHoldMagnitudes[1], 4);
    now = 2000;
    const second = acc.update([make(0)], { averageCount: 4, peakHoldMode: "hold" })[0];
    assert(second.displayMagnitudes[1] > 0 && second.displayMagnitudes[1] < 4, "EMA smooths drops");
    assert.strictEqual(second.peakHoldMagnitudes[1], 4, "hold retains peak");
    now = 3000;
    const decayed = acc.update([make(0)], { averageCount: 1, peakHoldMode: "decay", decayDbPerSec: 20 })[0];
    assert(decayed.peakHoldMagnitudes[1] < 4 && decayed.peakHoldMagnitudes[1] > 0.3, "decay reduces hold smoothly");
    assert.strictEqual(acc.decay("off"), false);
    now = 4000;
    assert.strictEqual(acc.decay("decay", 20), true);
    acc.clearHold();
    const afterClear = acc.update([make(1)], { averageCount: 1, peakHoldMode: "hold" })[0];
    assert.strictEqual(afterClear.peakHoldMagnitudes[1], 1);
    acc.reset("ch");
    assert.deepStrictEqual(acc.update([], {}), []);
});

scenario("fftAnalysis snaps to nearby peaks and computes marker deltas and harmonics", () => {
    const series = {
        df: 1,
        nyquistHz: 500,
        displayMagnitudes: Float64Array.from({ length: 501 }, (_, i) => (i === 50 ? 10 : 0.2))
    };
    const snap = fftAnalysis.snapBin(series, 52, { min: 0, max: 500 }, 500, false, 8);
    assert.deepStrictEqual(snap, { bin: 50, freqHz: 50, snapped: true });
    const noSnap = fftAnalysis.snapBin(series, 52, { min: 0, max: 500 }, 500, false, 0);
    assert.deepStrictEqual(noSnap, { bin: 52, freqHz: 52, snapped: false });
    const flat = fftAnalysis.snapBin(series, 200, { min: 0, max: 500 }, 500, false, 8);
    assert.strictEqual(flat.snapped, false);

    const delta = fftAnalysis.computeMarkerDelta(
        { freqHz: 50, amplitude: 2, db: 6 },
        { freqHz: 150, amplitude: 1, db: 0 }
    );
    assert.strictEqual(delta.df, 100);
    assert.strictEqual(delta.periodSec, 0.01);
    assert.strictEqual(delta.ratio, 3);
    assert.strictEqual(delta.dDb, -6);
    assert.strictEqual(delta.dAmp, -1);
    assert.strictEqual(fftAnalysis.computeMarkerDelta(null, null), null);

    assert.deepStrictEqual(fftAnalysis.computeHarmonics(60, 250, 5), [
        { order: 2, freqHz: 120 },
        { order: 3, freqHz: 180 },
        { order: 4, freqHz: 240 }
    ]);
    assert.deepStrictEqual(fftAnalysis.computeHarmonics(0, 250), []);
});

scenario("FFT peak snapping respects the visible range and pixel radius on both axes", () => {
    const series = { df: 1, magnitudes: Float64Array.from({ length: 101 }, (_, i) => (i === 50 ? 10 : 0.1)) };
    for (const log of [false, true]) {
        const project = log ? Math.log10 : (f) => f;
        const snap = (min, max, hz) =>
            fftAnalysis.snapBin(series, hz, { min: project(min), max: project(max) }, 800, log, 8);
        assert.equal(snap(50.7, 51.1, 50.9).snapped, false);
        assert.equal(snap(49, 52, 50.9).snapped, false);
        assert.equal(snap(20, 100, 50.6).bin, 50);
    }
});

scenario("Moving auto fills viewport up to 16384 and keeps latest mode responsive", () => {
    const raw = wave(30000, 1, (t) => (t < 29000 ? 0 : Math.sin((2 * Math.PI * t) / 16)));
    const limit = (options) => fftReadLimit(normalizeFftOptions(options));
    assert.equal(limit({}), 65536);
    assert.equal(limit({ autoSizes: [] }), 32768);
    assert.equal(limit({ sourceMode: "viewport", autoSizes: [["x", 64]] }), 32768);
    assert.equal(limit({ sourceMode: "latest", autoSizes: [["x", 64]] }), 256);
    assert.equal(
        limit({
            sourceMode: "latest",
            autoSizes: [
                ["x", 64],
                ["y", 512]
            ]
        }),
        1024
    );
    assert.equal(limit({ autoSizes: [], maxPoints: 128 }), 128);
    const liveViewport = computeSeriesFft(raw, { sourceMode: "viewport", autoSizes: [] });
    assert.strictEqual(liveViewport.fftSize, 16384);
    assert.strictEqual(liveViewport.sampleCount, 16384);
    const liveLatest = computeSeriesFft(raw, { sourceMode: "latest", autoSizes: [] });
    assert.strictEqual(liveLatest.fftSize, 1024);
    assert(liveLatest.magnitudes[64] > 0.9);
    assert.strictEqual(computeSeriesFft(raw).fftSize, 16384);
    assert.strictEqual(computeSeriesFft(raw, { fftSize: 4096 }).fftSize, 4096);
    assert.strictEqual(computeSeriesFft(wave(32768, 0.01), { sourceMode: "latest", autoSizes: [] }).fftSize, 16384);
    assert.strictEqual(computeSeriesFft(wave(35, 100), { sourceMode: "latest", autoSizes: [] }).fftSize, 16);
    const shortLatest = computeSeriesFft(wave(35), { sourceMode: "latest", autoSizes: [] });
    assert.strictEqual(shortLatest.fftSize, 1024);
    assert.strictEqual(shortLatest.sampleCount, 35);
    assert(shortLatest.zeroPadded);
    const shortViewport = computeSeriesFft(wave(35), { sourceMode: "viewport", autoSizes: [] });
    assert.strictEqual(shortViewport.fftSize, 32);
    assert.strictEqual(shortViewport.sampleCount, 32);
});

scenario("Moving auto keeps its window at power-of-two boundaries and tolerates modest clock jitter", () => {
    for (const length of [1023, 1024, 1025, 1023]) {
        const r = computeSeriesFft(wave(length, 10), { sourceMode: "latest", autoSizes: [] });
        assert.equal(r.fftSize, 128);
        assert.equal(r.sampleCount, 128);
        assert.equal(r.analysisRange.max - r.analysisRange.min, 1270);
    }
    // Latest mode: around the 64/128 rounding threshold (~90.5 Hz), each channel keeps its own previous size.
    for (const hz of [89, 92, 89, 92]) {
        const raw = wave(512, 1000 / hz);
        const autoSizes = [
            ["x", 64],
            ["y", 128]
        ];
        assert.equal(computeSeriesFft(raw, { sourceMode: "latest", autoSizes }).fftSize, 64);
        assert.equal(computeSeriesFft({ ...raw, name: "y" }, { sourceMode: "latest", autoSizes }).fftSize, 128);
    }
    assert.equal(computeSeriesFft(wave(512, 2), { sourceMode: "latest", autoSizes: [["x", 64]] }).fftSize, 512);

    // Viewport mode: 20% hysteresis deadband prevents chatter while sudden viewport changes jump in one frame.
    const vpPrev = [["x", 4096]];
    for (const length of [4096, 3900, 3200, 4096, 7000]) {
        assert.equal(computeSeriesFft(wave(length, 1), { sourceMode: "viewport", autoSizes: vpPrev }).fftSize, 4096);
    }
    assert.equal(computeSeriesFft(wave(3000, 1), { sourceMode: "viewport", autoSizes: vpPrev }).fftSize, 2048);
    assert.equal(computeSeriesFft(wave(7800, 1), { sourceMode: "viewport", autoSizes: vpPrev }).fftSize, 8192);
    assert.equal(computeSeriesFft(wave(20000, 1), { sourceMode: "viewport", autoSizes: [["x", 64]] }).fftSize, 16384);
});

scenario("Disabling DC removal restores exact integer offsets without losing the AC tone", () => {
    const raw = wave(256, 1, (t) => Math.round(100 * Math.sin((2 * Math.PI * t) / 16)));
    const base = 2n ** 60n;
    raw.item.type = "u64";
    raw.texts = Array.from(raw.values, (v, i) => [i, String(base + BigInt(v))]);
    raw.values.fill(Number(base));
    for (const window of WINDOWS)
        for (const fftSize of [256, 512]) {
            const dc = computeSeriesFft(raw, { window, fftSize, removeDc: false }).magnitudes;
            const ac = computeSeriesFft(raw, { window, fftSize }).magnitudes;
            assert(Math.abs(dc[0] / Number(base) - 1) < 1e-12);
            assert(Math.abs(dc[fftSize / 16] - 100) < 1);
            assert(Math.abs(dc[fftSize / 16] - ac[fftSize / 16]) < 1e-8);
            const reference = computeSeriesFft(
                wave(256, 1, () => 1),
                { window, fftSize, removeDc: false }
            );
            assert(Math.abs(dc[1] / Number(base) - reference.magnitudes[1]) < 1e-12);
        }
});

scenario("Averaging consumes each window once, tolerates jitter and realigns longer spectra", () => {
    const acc = fftAnalysis.createTraceAccumulator();
    const frame = (amp, df, min, bin = 16) => {
        const magnitudes = new Float64Array(513);
        magnitudes[bin] = amp;
        return {
            name: "a",
            status: "ok",
            df,
            fftSize: 1024,
            magnitudes,
            sampleCount: 1024,
            analysisRange: { min, max: min + 1023 }
        };
    };
    const cfg = { averageCount: 4, peakHoldMode: "hold" };
    const push = (...args) => acc.update([frame(...args)], cfg)[0];
    push(4, 1, 0);
    const second = push(0, 1.00024414, 100);
    const y = second.displayMagnitudes[16];
    assert(y > 2 && y < 3);
    assert.equal(second.peakHoldMagnitudes[16], 4);
    acc.clearHold();
    const same = push(0, 1.00024414, 100);
    assert.equal(same.displayMagnitudes[16], y);
    assert.equal(same.peakHoldMagnitudes[16], y);
    assert.equal(push(1, 2, 200).displayMagnitudes[16], 1);
    acc.reset();
    push(8, 1, 0, 400);
    const moved = push(1, 1.005, 100, 398);
    assert.equal(moved.peakHoldMagnitudes[398], 8);
    assert(moved.displayMagnitudes[398] > 4);
    assert.equal(push(1, 1.005, 0, 398).peakHoldMagnitudes[398], 1);
});

scenario("Real-FFT Radix-4/2 and Dirichlet offset match direct DFT across windows, lengths and integer bases", () => {
    function refWeight(window, c) {
        if (window === "rect") return 1;
        if (window === "hann") return 0.5 * (1 - c);
        if (window === "hamming") return 0.54 - 0.46 * c;
        const c2 = 2 * c * c - 1;
        if (window === "blackman") return 0.42 - 0.5 * c + 0.08 * c2;
        const c3 = 4 * c * c * c - 3 * c;
        if (window === "blackmanharris") return 0.35875 - 0.48829 * c + 0.14128 * c2 - 0.01168 * c3;
        const c4 = 2 * c2 * c2 - 1;
        return 0.21557895 - 0.41663158 * c + 0.277263158 * c2 - 0.083578947 * c3 + 0.006947368 * c4;
    }
    function directDft(values, fftSize, window, removeDc, base = 0) {
        const len = values.length;
        let mean = 0;
        if (removeDc) {
            for (let i = 0; i < len; i++) mean += values[i];
            mean /= len;
        }
        const windowed = new Float64Array(len);
        const wArr = new Float64Array(len);
        let sum = 0;
        for (let i = 0; i < len; i++) {
            const w = refWeight(window, Math.cos((2 * Math.PI * i) / len));
            wArr[i] = w;
            sum += w;
            windowed[i] = (values[i] - mean) * w;
        }
        const half = fftSize >> 1;
        const mags = new Float64Array(half + 1);
        for (let k = 0; k <= half; k++) {
            let re = 0,
                im = 0,
                wre = 0,
                wim = 0;
            const step = (-2 * Math.PI * k) / fftSize;
            for (let n = 0; n < len; n++) {
                const a = step * n;
                const c = Math.cos(a),
                    s = Math.sin(a);
                re += windowed[n] * c;
                im += windowed[n] * s;
                if (!removeDc && base) {
                    wre += wArr[n] * c;
                    wim += wArr[n] * s;
                }
            }
            if (!removeDc && base) {
                re += base * wre;
                im += base * wim;
            }
            mags[k] = (Math.hypot(re, im) * (k === 0 || k === half ? 1 : 2)) / sum;
        }
        return mags;
    }

    // Even and odd log2(N/2) sizes, unpadded and odd/even zero-padded lengths.
    for (const [len, fftSize] of [
        [16, "auto"],
        [32, "auto"],
        [64, "auto"],
        [128, "auto"],
        [37, 256],
        [96, 256],
        [131, 512]
    ]) {
        const raw = wave(len, 1, (t) => 1.7 + 2.3 * Math.sin(t * 0.41) - 0.9 * Math.cos(t * 1.17));
        const actualSize = fftSize === "auto" ? len : fftSize;
        for (const window of WINDOWS) {
            for (const removeDc of [true, false]) {
                const res = computeSeriesFft(raw, { window, fftSize, removeDc });
                const ref = directDft(raw.values, actualSize, window, removeDc);
                let maxDiff = 0;
                for (let k = 0; k < ref.length; k++) maxDiff = Math.max(maxDiff, Math.abs(res.magnitudes[k] - ref[k]));
                assert(maxDiff < 1e-12, `${window} len=${len} N=${actualSize} dc=${removeDc} diff=${maxDiff}`);
            }
        }
    }

    // Negative i64 crossing a 9-digit decimal prefix boundary, unsorted texts, omitted String(v) values, and transfer helper.
    const negBase = -9223372036000000000n;
    const len = 73;
    const offsets = Float64Array.from({ length: len }, (_, i) => i - 10);
    const negBigs = Array.from(offsets, (d) => negBase + BigInt(d));
    const negTexts = [];
    for (let i = len - 1; i >= 0; i--) {
        const s = String(negBigs[i]);
        // Omit entries where String(Number(s)) === s to match chartHistoryStore behavior.
        if (String(Number(s)) !== s) negTexts.push([i, s]);
    }
    const negRaw = {
        name: "i64_neg",
        item: { type: "i64" },
        times: Float64Array.from({ length: len }, (_, i) => i),
        values: Float64Array.from(negBigs, (b) => Number(b)),
        present: new Uint8Array(len).fill(1),
        texts: negTexts
    };
    const packed = packChannelForTransfer(negRaw);
    assert.deepStrictEqual(packed.texts, []);
    for (const window of WINDOWS) {
        for (const removeDc of [true, false]) {
            const directRes = computeSeriesFft(negRaw, { window, fftSize: 256, removeDc });
            const xferRes = computeSeriesFft(packed, { window, fftSize: 256, removeDc });
            const refDeltas = Float64Array.from(negBigs, (b) => Number(b - negBigs[0]));
            const ref = directDft(refDeltas, 256, window, removeDc, Number(negBigs[0]));
            const normScale = removeDc ? 1 : Math.abs(Number(negBigs[0]));
            for (let k = 0; k < ref.length; k++) {
                const scale = Math.max(normScale, ref[k]);
                assert(
                    Math.abs(directRes.magnitudes[k] - ref[k]) / scale < 1e-12,
                    `i64 direct mismatch ${window} dc=${removeDc} bin=${k}`
                );
                assert(
                    Math.abs(xferRes.magnitudes[k] - directRes.magnitudes[k]) / scale < 1e-12,
                    `i64 transfer mismatch ${window} dc=${removeDc} bin=${k}`
                );
            }
        }
    }

    // Float channel carrying non-integer decimal text falls back cleanly without breaking.
    const floatWithText = wave(64, 1, (t) => 1.5 + Math.sin((2 * Math.PI * t) / 8));
    floatWithText.texts = [[5, "1.5000000000000002"]];
    const floatRes = computeSeriesFft(floatWithText, { fftSize: 256, removeDc: false });
    assert.strictEqual(floatRes.status, "ok");
    assert(Math.abs(floatRes.magnitudes[0] - 1.5) < 1e-12);
    assert(Math.abs(floatRes.magnitudes[32] - 1) < 1e-9);
    assert.strictEqual(fftAnalysis.detectPeaks, detectPeaks);
});

scenario("Packed 64-bit samples preserve missing values and never silently wrap malformed text", () => {
    const raw = wave(32, 1, (i) => i);
    raw.item.type = "u64";
    raw.present[0] = 0;
    raw.texts = [
        [0, "invalid"],
        [1, "18446744073709551615"]
    ];
    const packed = packChannelForTransfer(raw);
    assert.equal(packed.exactValues[1], 18446744073709551615n);
    assert.equal(packed.exactValues[2], 2n);
    assert.deepStrictEqual(computeSeriesFft(packed), computeSeriesFft(raw));
    for (const text of ["18446744073709551616", "-1", "1.25"]) {
        raw.texts = [[1, text]];
        assert.strictEqual(packChannelForTransfer(raw), raw);
    }
});

scenario("Dense Unix timestamps preserve exact timing quantiles including histogram overflow and reuse", () => {
    const origin = 2 ** 40;
    for (const period of [0, 10, 25, 0]) {
        const raw = wave(8194);
        let ticks = 0;
        raw.times = raw.times.map((i) => {
            ticks += period && i % period === 0 ? 9000 : 2400 + ((i * 137) % 1100);
            return ticks / 4096;
        });
        const reference = computeSeriesFft(raw, { autoSizes: [] });
        const shifted = computeSeriesFft({ ...raw, times: raw.times.map((t) => origin + t) }, { autoSizes: [] });
        for (const key of ["sampleRateHz", "jitterRatio", "sampleCount", "gapCount", "resampled", "highJitter"])
            assert.equal(shifted[key], reference[key], key);
    }
});

scenario("Floyd-Rivest quantiles, unsorted gaps and sliced resampling match sorted reference", () => {
    const len = 4096;
    const times = new Float64Array(len);
    for (let i = 0; i < len; i++) {
        // Quantized steps with heavy duplicates plus jitter > 2%.
        const step = i % 10 === 0 ? 1.08 : i % 10 === 5 ? 0.92 : 1.0;
        times[i] = i === 0 ? 0 : times[i - 1] + step;
    }
    const values = Float64Array.from(times, (t) => 2 * Math.sin((2 * Math.PI * t) / 32));
    const raw = {
        name: "q",
        item: { type: "f32" },
        times,
        values,
        present: new Uint8Array(len).fill(1),
        gaps: [200, 50]
    };
    const res = computeSeriesFft(raw, { fftSize: 512, window: "hann" });
    const segSteps = Float64Array.from({ length: len - 201 }, (_, i) => times[200 + i + 1] - times[200 + i]).sort();
    const pct = (p) => {
        const idx = (segSteps.length - 1) * p;
        const lo = Math.floor(idx);
        return segSteps[lo] + (segSteps[Math.ceil(idx)] - segSteps[lo]) * (idx - lo);
    };
    const dt = (times[len - 1] - times[200]) / (len - 201);
    assert.strictEqual(res.sampleRateHz, 1000 / dt);
    assert.strictEqual(res.jitterRatio, (pct(0.95) - pct(0.05)) / dt);
    assert.strictEqual(res.resampled, true);
    assert.strictEqual(res.sampleCount, 512);
    assert.strictEqual(res.fftSize, 512);
    assert.strictEqual(res.gapCount, 2);
    assert.strictEqual(res.peaks[0].bin, 16);
});

scenario(
    "Fixed-size and timeline-moving FFT resist jitter, transient slowdowns, quantized clocks and power-of-two cliffs",
    () => {
        // 200 Hz stream with ±24% jitter, periodic 18 ms OS hiccups, and 12-sample USB slowdown bursts.
        let seed = 42;
        const rand = () => {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            return seed / 4294967296;
        };
        const total = 7000;
        const times = new Float64Array(total);
        for (let i = 1; i < total; i++) {
            let dt = 3.8 + rand() * 2.4;
            if (i % 700 === 0) dt = 18;
            if (i % 1500 >= 200 && i % 1500 < 212) dt = 12;
            times[i] = times[i - 1] + dt;
        }
        const values = Float64Array.from(times, (t) => Math.sin((2 * Math.PI * 25 * t) / 1000));
        const present = new Uint8Array(total).fill(1);
        let prevSpan = null;
        for (let end = 5000; end <= total; end += 73) {
            const r = computeSeriesFft(
                {
                    name: "ch",
                    item: { type: "f32" },
                    times: times.subarray(0, end),
                    values: values.subarray(0, end),
                    present: present.subarray(0, end)
                },
                { fftSize: 4096 }
            );
            assert.strictEqual(r.status, "ok");
            assert.strictEqual(r.sampleCount, 4096);
            const span = r.analysisRange.max - r.analysisRange.min;
            if (prevSpan !== null) assert(Math.abs(span - prevSpan) / prevSpan < 0.01);
            prevSpan = span;
        }

        // A tiny post-gap tail cannot collapse a fixed 4096-point segment; once >=25% arrives it transitions cleanly.
        const gapped = wave(4040, 1);
        gapped.gaps = Uint32Array.of(4000);
        const holdPre = computeSeriesFft(gapped, { fftSize: 4096 });
        assert.strictEqual(holdPre.sampleCount, 4000);
        assert.strictEqual(holdPre.analysisRange.max, 3999);
        const recovered = wave(5024, 1);
        recovered.gaps = Uint32Array.of(4000);
        const switched = computeSeriesFft(recovered, { fftSize: 4096 });
        assert.strictEqual(switched.sampleCount, 1024);
        assert.strictEqual(switched.analysisRange.min, 4000);
        assert.strictEqual(switched.analysisRange.max, 5023);

        // Quantized clocks (30/400/667 Hz) and USB burst pairs (0.15/0.85 ms) use smooth meanDt instead of flipping p50.
        for (const [stepFn, expectedHz] of [
            [(i) => (i % 3 === 0 ? 34 : 33), 30],
            [(i) => (i & 1 ? 3 : 2), 400],
            [(i) => (i & 1 ? 2 : 1), 1000 / 1.5],
            [(i) => (i & 1 ? 0.85 : 0.15), 2000]
        ]) {
            const ts = new Float64Array(4200);
            for (let i = 1; i < ts.length; i++) ts[i] = ts[i - 1] + stepFn(i);
            const vs = Float64Array.from(ts, (t) => Math.sin((2 * Math.PI * 5 * t) / 1000));
            let minW = Infinity,
                maxW = 0;
            for (let end = 4100; end <= 4140; end++) {
                const r = computeSeriesFft(
                    { name: "q", item: { type: "f32" }, times: ts.subarray(0, end), values: vs.subarray(0, end) },
                    { fftSize: 2048 }
                );
                assert(Math.abs(r.sampleRateHz - expectedHz) / expectedHz < 0.002);
                const w = r.analysisRange.max - r.analysisRange.min;
                if (w < minW) minW = w;
                if (w > maxW) maxW = w;
            }
            assert((maxW - minW) / minW < 0.002, "window width stays rock-solid across sliding frames");
        }

        // Non-moving auto (historical/timeline inspection) avoids halving on a small power-of-two boundary dropout.
        assert.strictEqual(computeSeriesFft(wave(4096, 1)).fftSize, 4096);
        assert.strictEqual(computeSeriesFft(wave(4095, 1)).fftSize, 4096);
        assert.strictEqual(computeSeriesFft(wave(3900, 1)).fftSize, 4096);
        assert.strictEqual(computeSeriesFft(wave(3800, 1)).fftSize, 2048);
    }
);

scenario("Column-inversion decimation matches naive bin-by-bin decimation across scales and Y modes", () => {
    const raw = wave(8192, 1, (t) => 2.5 * Math.sin((2 * Math.PI * t) / 32) + 0.4 * Math.cos((2 * Math.PI * t) / 7));
    const res = computeSeriesFft(raw, { fftSize: 8192, window: "hann", removeDc: false });
    const mags = res.magnitudes;
    const last = mags.length - 1;
    const pw = 320,
        ph = 200,
        padL = 64,
        padT = 16;

    for (const log of [false, true]) {
        const start = log ? 1 : 0;
        const xMin = log ? Math.log10(res.df) : 0;
        const xMax = log ? Math.log10(res.nyquistHz) : res.nyquistHz;
        const xSpan = xMax - xMin;
        for (const [db, rms] of [
            [true, false],
            [false, false],
            [false, true],
            [true, true]
        ]) {
            const yMax = db ? 10 : 4;
            const ySpan = db ? 130 : 4;
            const fast = fftAnalysis.decimateCurveCoords(
                start,
                last,
                res.df,
                log,
                mags,
                2,
                rms,
                db,
                -120,
                xMin,
                xSpan,
                yMax,
                ySpan,
                padL,
                padT,
                pw,
                ph
            );
            const naive = fftAnalysis.decimateSpectrum(
                start,
                last,
                (i) => (log ? Math.log10(i * res.df) : i * res.df),
                (i) => {
                    const a = scaleAmplitude(mags[i], 2, rms, i === 0 || i === last);
                    return db ? toDb(a, -120) : a;
                },
                (x) => padL + ((x - xMin) / xSpan) * pw,
                (y) => padT + ((yMax - y) / ySpan) * ph,
                padL,
                pw
            );
            assert.strictEqual(fast.length, naive.length * 2, `len mismatch log=${log} db=${db} rms=${rms}`);
            let maxDiff = 0;
            for (let i = 0; i < naive.length; i++) {
                maxDiff = Math.max(maxDiff, Math.abs(fast[i * 2] - naive[i].x), Math.abs(fast[i * 2 + 1] - naive[i].y));
            }
            assert(maxDiff < 1e-10, `coord diff ${maxDiff} for log=${log} db=${db} rms=${rms}`);
        }
    }
});

scenario(
    "computeBatchFft and createFftBatch match computeSeriesFft across jitter, gaps, sub-ms and NaN channels",
    () => {
        const len = 2048;
        const jitterTimes = new Float64Array(len);
        for (let i = 0; i < len; i++) jitterTimes[i] = i * 0.5 + (((i * 2654435761) >>> 0) % 100) * 0.0008;
        const ch0 = {
            name: "a",
            item: { type: "f32" },
            times: jitterTimes,
            values: Float64Array.from(jitterTimes, (t) => 2 * Math.sin((2 * Math.PI * t) / 16)),
            gaps: Uint32Array.of(50)
        };
        const ch1 = {
            name: "b",
            item: { type: "f32" },
            times: new Float64Array(jitterTimes),
            values: Float64Array.from(jitterTimes, (t) => 1.5 * Math.cos((2 * Math.PI * t) / 32)),
            gaps: Uint32Array.of(50)
        };
        const chNaN = {
            name: "c",
            item: { type: "f32" },
            times: jitterTimes,
            values: Float64Array.from(jitterTimes, (t, i) => (i === 500 ? NaN : Math.sin((2 * Math.PI * t) / 8))),
            gaps: Uint32Array.of(50)
        };
        const opts = { fftSize: 1024, window: "hann" };
        const batched = computeBatchFft([ch0, ch1, chNaN], opts);
        const runner = createFftBatch(opts);
        const streamed = [ch0, ch1, chNaN].map((c) => runner.compute(c));
        for (let idx = 0; idx < 3; idx++) {
            const ref = computeSeriesFft([ch0, ch1, chNaN][idx], opts);
            assert.deepStrictEqual(batched[idx], ref, `batched mismatch ch${idx}`);
            assert.deepStrictEqual(streamed[idx], ref, `streamed mismatch ch${idx}`);
        }

        // Sub-ms float grid (i * 0.1) detects uniform clock accurately without spurious resampling.
        const subMs = {
            name: "sub",
            item: { type: "f32" },
            times: Float64Array.from({ length: 1024 }, (_, i) => i * 0.1),
            values: Float64Array.from({ length: 1024 }, (_, i) => Math.sin((2 * Math.PI * i) / 16))
        };
        const subRes = computeSeriesFft(subMs, { fftSize: 1024 });
        assert.strictEqual(subRes.resampled, false);
        assert(Math.abs(subRes.sampleRateHz - 10000) < 1e-9);
        assert.strictEqual(subRes.peaks[0].bin, 64);

        // Growing zero-padded non-power-of-two Hann windows stay accurate and preserve Float32 monomorphic accumulator.
        for (const growLen of [301, 319, 355]) {
            const raw = wave(growLen, 1, (t) => 1.25 * Math.sin((2 * Math.PI * t) / 16));
            const res = computeSeriesFft(raw, { fftSize: 1024, window: "hann" });
            assert.strictEqual(res.zeroPadded, true);
            assert.strictEqual(res.peaks[0].bin, 64);
            assert(Math.abs(res.peaks[0].amplitude - 1.25) < 0.02);
        }

        // Accumulator keeps Float32Array display/peakHold monomorphic while avoiding Float32 overflow in avgPower.
        const acc = fftAnalysis.createTraceAccumulator({ now: () => 1000 });
        const f32Mags = new Float32Array(33);
        f32Mags[8] = 1e20;
        const frame = {
            name: "hi",
            status: "ok",
            fftSize: 64,
            df: 10,
            window: "hann",
            removeDc: false,
            sampleCount: 64,
            analysisRange: { min: 0, max: 63 },
            magnitudes: f32Mags,
            peaks: []
        };
        const out = acc.update([frame], { averageCount: 4, peakHoldMode: "hold" })[0];
        assert.ok(out.displayMagnitudes instanceof Float32Array);
        assert.ok(out.peakHoldMagnitudes instanceof Float32Array);
        assert.ok(Number.isFinite(out.displayMagnitudes[8]) && Math.abs(out.displayMagnitudes[8] / 1e20 - 1) < 1e-5);
    }
);

scenario(
    "fftAnalysis power-domain decimation, lazy focused decay/peaks, log nearest marker, view history and report",
    () => {
        // Power-domain summarizeCurveColumns + projectColumnSummary match amplitude path to < 1e-10.
        const raw = wave(
            4096,
            1,
            (t) => 2.5 * Math.sin((2 * Math.PI * t) / 16) + 0.4 * Math.cos((2 * Math.PI * t) / 5)
        );
        const res = computeSeriesFft(raw, { fftSize: 4096, window: "hann" });
        const mags = res.magnitudes;
        const power = Float64Array.from(mags, (m) => m * m);
        const last = mags.length - 1;
        for (const log of [false, true]) {
            const start = log ? 1 : 0;
            const xMin = log ? Math.log10(res.df) : 0;
            const xSpan = (log ? Math.log10(res.nyquistHz) : res.nyquistHz) - xMin;
            for (const [db, rms] of [
                [true, false],
                [false, false],
                [false, true]
            ]) {
                const yMax = db ? 10 : 4;
                const ySpan = db ? 130 : 4;
                const ampCoords = fftAnalysis.projectColumnSummary(
                    fftAnalysis.summarizeCurveColumns(
                        start,
                        last,
                        res.df,
                        log,
                        mags,
                        2,
                        rms,
                        xMin,
                        xSpan,
                        64,
                        300,
                        false
                    ),
                    db,
                    -120,
                    yMax,
                    ySpan,
                    16,
                    200
                );
                const powCoords = fftAnalysis.projectColumnSummary(
                    fftAnalysis.summarizeCurveColumns(
                        start,
                        last,
                        res.df,
                        log,
                        power,
                        2,
                        rms,
                        xMin,
                        xSpan,
                        64,
                        300,
                        true
                    ),
                    db,
                    -120,
                    yMax,
                    ySpan,
                    16,
                    200
                );
                assert.strictEqual(powCoords.length, ampCoords.length);
                let maxDiff = 0;
                for (let i = 0; i < ampCoords.length; i++) {
                    maxDiff = Math.max(maxDiff, Math.abs(powCoords[i] - ampCoords[i]));
                }
                assert(maxDiff < 1e-10, `power vs amp coord diff ${maxDiff} log=${log} db=${db} rms=${rms}`);
            }
        }

        // Focused-only lazy decay matches multi-tick decay mathematically when idle channel catches up later.
        let now = 1000;
        const acc = fftAnalysis.createTraceAccumulator({ now: () => now });
        const mk = (name, amp, min) => ({
            name,
            status: "ok",
            fftSize: 64,
            df: 10,
            nyquistHz: 320,
            sampleRateHz: 640,
            sampleCount: 64,
            window: "hann",
            removeDc: true,
            analysisRange: { min, max: min + 63 },
            magnitudes: Float32Array.from([0, amp, 0, 0, 0, 0, 0, 0]),
            peaks: [{ bin: 1, freqHz: 10, amplitude: amp }]
        });
        acc.update([mk("a", 10, 0), mk("b", 10, 0)], { averageCount: 4, peakHoldMode: "decay", focusedName: "a" });
        now = 1050;
        const afterDrop = acc.update([mk("a", 0.5, 64), mk("b", 0.5, 64)], {
            averageCount: 4,
            peakHoldMode: "decay",
            focusedName: "a"
        });
        assert.ok(afterDrop[0].displayPower instanceof Float64Array, "averaged trace exposes power buffer");
        assert.ok(afterDrop[0].peakHoldPower instanceof Float64Array, "averaged hold exposes power buffer");
        const verB0 = afterDrop[1].peakHoldVersion;
        for (let tick = 0; tick < 10; tick++) {
            now += 50;
            assert.strictEqual(acc.decay("decay", 8, "a"), true, "focused channel decays each tick");
        }
        assert.strictEqual(afterDrop[1].peakHoldVersion, verB0, "unfocused channel skips idle decay ticks");
        // Catching up channel B in one pass yields the exact same decayed power as 10 ticks on channel A.
        assert.strictEqual(acc.decay("decay", 8, "b"), true, "unfocused channel catches up on demand");
        assert(
            Math.abs(afterDrop[0].peakHoldPower[1] - afterDrop[1].peakHoldPower[1]) < 1e-10,
            "1-pass lazy decay matches 10-tick stepwise decay"
        );
        // Lazy peaks on non-focused channel resolve accurately on demand.
        assert.strictEqual(afterDrop[1].peaks[0].bin, 1);
        assert(afterDrop[1].peaks[0].amplitude > 0);
        // snapBin operates directly in power domain without materializing displayMagnitudes.
        const snapPow = fftAnalysis.snapBin(afterDrop[0], 16, { min: 0, max: 320 }, 320, false, 8);
        assert.strictEqual(snapPow.bin, 1);
        assert.strictEqual(snapPow.snapped, true);

        // Log-axis nearest marker compares in log10 space (200 Hz is visually closer to 1000 Hz than 10 Hz).
        const markers = [{ freqHz: 10 }, { freqHz: 1000 }];
        assert.strictEqual(fftAnalysis.nearestMarkerIndex(markers, 200, false), 0, "linear chooses 10 Hz");
        assert.strictEqual(fftAnalysis.nearestMarkerIndex(markers, 200, true), 1, "log chooses 1000 Hz");

        // 20-step view history caps at limit, coalesces consecutive wheel ticks, and suppresses duplicates.
        const hist = fftAnalysis.createViewHistory(3);
        hist.push({ viewX: null, viewY: null, autoY: true });
        assert.strictEqual(hist.push({ viewX: null, viewY: null, autoY: true }), false, "suppress duplicate");
        assert.strictEqual(hist.pushWheel({ viewX: { min: 1, max: 10 }, viewY: null, autoY: true }, 100, 400), true);
        assert.strictEqual(hist.pushWheel({ viewX: { min: 2, max: 9 }, viewY: null, autoY: true }, 250, 400), false);
        hist.push({ viewX: { min: 3, max: 8 }, viewY: null, autoY: true });
        hist.push({ viewX: { min: 4, max: 7 }, viewY: null, autoY: true });
        assert.strictEqual(hist.size(), 3, "caps history at limit");
        assert.deepStrictEqual(hist.pop().viewX, { min: 4, max: 7 });
        hist.clear();
        assert.strictEqual(hist.pop(), null);

        // windowEnbw & formatMarkerReport include RBW on zero-padded frames and ENBW.
        assert.strictEqual(fftAnalysis.windowEnbw("hann"), 1.5);
        assert.strictEqual(fftAnalysis.windowEnbw("unknown"), null);
        const report = fftAnalysis.formatMarkerReport(
            {
                name: "tone",
                sampleRateHz: 1000,
                df: 1000 / 512,
                sampleCount: 256,
                fftSize: 512,
                window: "hann",
                peaks: [{ bin: 32, freqHz: 62.5, amplitude: 2 }]
            },
            "tone",
            [
                { freqHz: 62.5, bin: 32, amplitude: 2, db: 6.02 },
                { freqHz: 125, bin: 64, amplitude: 0.5, db: -6.02 }
            ],
            "db"
        );
        assert.match(report, /RBW 3\.906 Hz/);
        assert.match(report, /ENBW 1\.50 bins/);
        assert.match(report, /M1 62\.5 Hz/);
        assert.match(report, /M2 125 Hz/);
        assert.match(report, /Δf \+62\.5 Hz/);
    }
);

scenario(
    "DSP-1: Window-aware separation and sidelobe envelope prevent zero-padded sidelobes from hijacking P2/P3",
    () => {
        const fs = 1000;
        const rawHarm = wave(
            512,
            1,
            (t) => Math.sin((2 * Math.PI * 50 * t) / fs) + 10 ** (-35 / 20) * Math.sin((2 * Math.PI * 100 * t) / fs)
        );
        const padded = computeSeriesFft(rawHarm, { fftSize: 4096, window: "hann" });
        assert.strictEqual(padded.zeroPadded, true);
        assert(padded.peaks.length >= 2, "detects fundamental and -35 dB 2nd harmonic");
        assert(Math.abs(padded.peaks[0].freqHz - 50) < 0.05, "P1 hits 50 Hz: " + padded.peaks[0].freqHz);
        assert(
            Math.abs(padded.peaks[1].freqHz - 100) < 0.1,
            "P2 hits 100 Hz, not Hann sidelobe: " + padded.peaks[1].freqHz
        );

        // Pure single tone zero-padded 8x under Hann leaves only 1 peak (all sidelobes rejected).
        const pure = wave(512, 1, (t) => Math.sin((2 * Math.PI * 50 * t) / fs));
        const pureRes = computeSeriesFft(pure, { fftSize: 4096, window: "hann" });
        assert.strictEqual(pureRes.peaks.length, 1, "pure zero-padded tone yields only P1");
        assert(Math.abs(pureRes.peaks[0].freqHz - 50) < 0.05);

        // Blackman-Harris detects a -80 dB 3rd harmonic cleanly without sidelobe false positives.
        const deep = wave(
            1024,
            1,
            (t) => Math.sin((2 * Math.PI * 50 * t) / fs) + 1e-4 * Math.sin((2 * Math.PI * 150 * t) / fs)
        );
        const deepRes = computeSeriesFft(deep, { fftSize: 4096, window: "blackmanharris" });
        assert(deepRes.peaks.length >= 2);
        assert(Math.abs(deepRes.peaks[0].freqHz - 50) < 0.02);
        assert(Math.abs(deepRes.peaks[1].freqHz - 150) < 0.05);

        // Rectangular window zero-padded rejects -13.4 dB / -17.9 dB sinc sidelobes to surface a -22 dB second tone.
        const rectDual = wave(
            512,
            1,
            (t) => Math.sin((2 * Math.PI * 50 * t) / fs) + 10 ** (-22 / 20) * Math.sin((2 * Math.PI * 120 * t) / fs)
        );
        const rectRes = computeSeriesFft(rectDual, { fftSize: 4096, window: "rect" });
        assert(rectRes.peaks.length >= 2);
        assert(Math.abs(rectRes.peaks[1].freqHz - 120) < 0.2, "rect P2 hits 120 Hz: " + rectRes.peaks[1].freqHz);

        // Power-domain peak detection applies identical sidelobe rejection and returns linear amplitude.
        const power = Float64Array.from(padded.magnitudes, (v) => v * v);
        const powPeaks = fftAnalysis.detectPeaksFromPower(power, padded.df, 3, { window: "hann", zeroPadRatio: 8 });
        assert(powPeaks.length >= 2);
        assert(Math.abs(powPeaks[1].freqHz - 100) < 0.1);
        assert(Math.abs(powPeaks[0].amplitude - padded.peaks[0].amplitude) < 1e-9);
    }
);

scenario("DSP-2: Sub-bin interpolation eliminates off-bin frequency error and amplitude scalloping", () => {
    // 50.35 Hz sampled at 200 Hz (dt = 5 ms), M = 256 -> bin = 64.448 (worst-case ~0.45 bin off-grid; raw error 0.35 Hz).
    const raw = wave(256, 5, (t) => 2.5 * Math.sin((2 * Math.PI * 50.35 * t) / 1000));
    const bounds = {
        hann: { f: 0.002, a: 0.005 },
        rect: { f: 0.015, a: 0.03 },
        blackmanharris: { f: 0.005, a: 0.015 },
        blackman: { f: 0.01, a: 0.03 },
        hamming: { f: 0.02, a: 0.12 },
        flattop: { f: 0.05, a: 0.06 }
    };
    for (const [window, tol] of Object.entries(bounds)) {
        const res = computeSeriesFft(raw, { fftSize: 256, window });
        const p = res.peaks[0];
        assert.strictEqual(p.bin, 64, window + " keeps integer bin index");
        assert(Math.abs(p.freqHz - 50.35) < tol.f, `${window} freq=${p.freqHz}`);
        assert(Math.abs(p.amplitude - 2.5) < tol.a, `${window} amp=${p.amplitude}`);
    }
    // Zero-padded 4x refinement achieves sub-millihertz accuracy for Hann and Blackman-Harris.
    for (const window of ["hann", "blackmanharris"]) {
        const padded = computeSeriesFft(raw, { fftSize: 1024, window });
        const p = padded.peaks[0];
        assert(Math.abs(p.freqHz - 50.35) < 0.002, `${window} padded freq=${p.freqHz}`);
        assert(Math.abs(p.amplitude - 2.5) < 0.005, `${window} padded amp=${p.amplitude}`);
    }
    // Symmetric broadband hump does not get falsely shifted by closed-form pure-tone estimators.
    const hump = detectPeaks(Float64Array.from([0, 0, 0.8, 1.0, 0.8, 0, 0]), 10, 3, {
        window: "hann",
        zeroPadRatio: 1
    });
    assert.strictEqual(hump[0].freqHz, 30);
    assert.strictEqual(hump[0].amplitude, 1.0);
    // Edge bin 1 and Nyquist-1 skip interpolation to avoid half-scaled DC/Nyquist neighbor bias.
    const edge = detectPeaks(Float64Array.from([0, 2, 0.5, 0, 0, 0.5, 3, 0.2]), 10, 3, {
        window: "hann",
        zeroPadRatio: 1
    });
    assert.strictEqual(edge[0].bin, 6);
    assert.strictEqual(edge[0].freqHz, 60);
    assert.strictEqual(edge[1].bin, 1);
    assert.strictEqual(edge[1].freqHz, 10);
});

scenario(
    "DSP-3: Ratio-capped Cubic Hermite resampling preserves high-frequency amplitude and USB burst stability",
    () => {
        const N = 2048;
        const jitterTimes = new Float64Array(N);
        let seed = 0x12345678;
        for (let i = 0; i < N; i++) {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            const j = (seed / 0xffffffff - 0.5) * 0.4; // +/-20% jitter around 1 ms
            jitterTimes[i] = Math.max(i === 0 ? 0 : jitterTimes[i - 1] + 0.05, i + j);
        }
        for (const [freqHz, maxDbErr] of [
            [250, 0.4],
            [350, 1.6]
        ]) {
            const vals = Float64Array.from(jitterTimes, (t) => 2 * Math.sin((2 * Math.PI * freqHz * t) / 1000));
            const res = computeSeriesFft(
                { name: "j", item: { type: "f64" }, times: jitterTimes, values: vals },
                { fftSize: 2048, window: "hann" }
            );
            assert.strictEqual(res.resampled, true);
            assert(Math.abs(res.peaks[0].freqHz - freqHz) < 1.5, `freq ${freqHz}: got ${res.peaks[0].freqHz}`);
            const dbErr = Math.abs(20 * Math.log10(res.peaks[0].amplitude / 2));
            assert(dbErr < maxDbErr, `Hermite jitter amp error at ${freqHz} Hz: ${dbErr.toFixed(2)} dB`);
        }

        // Clustered USB burst pairs (0.25 ms / 1.75 ms -> 7x ratio > 3x Hermite cap) remain bounded and batch-identical.
        const burstTimes = new Float64Array(N);
        for (let i = 1; i < N; i++) burstTimes[i] = burstTimes[i - 1] + (i % 2 === 1 ? 0.25 : 1.75);
        const chA = {
            name: "burstA",
            item: { type: "f64" },
            times: burstTimes,
            values: Float64Array.from(burstTimes, (t) => 2 * Math.sin((2 * Math.PI * 125 * t) / 1000))
        };
        const chB = {
            name: "burstB",
            item: { type: "f64" },
            times: new Float64Array(burstTimes),
            values: Float64Array.from(burstTimes, (t) => 1.5 * Math.cos((2 * Math.PI * 200 * t) / 1000))
        };
        const singleA = computeSeriesFft(chA, { fftSize: 1024, window: "hann" });
        const singleB = computeSeriesFft(chB, { fftSize: 1024, window: "hann" });
        const [batchA, batchB] = computeBatchFft([chA, chB], { fftSize: 1024, window: "hann" });
        assert.strictEqual(singleA.status, "ok");
        assert(Math.abs(singleA.peaks[0].freqHz - 125) < 0.2);
        assert(Math.abs(20 * Math.log10(singleA.peaks[0].amplitude / 2)) < 1.2);
        assert(singleA.peaks[0].amplitude <= 2.05, "ratio cap prevents derivative overshoot on USB bursts");
        assert.deepStrictEqual(
            batchA.magnitudes,
            singleA.magnitudes,
            "shared Hermite batch matches single A bit-for-bit"
        );
        assert.deepStrictEqual(
            batchB.magnitudes,
            singleB.magnitudes,
            "shared Hermite batch matches single B bit-for-bit"
        );
    }
);

scenario(
    "DSP-4: Welch 50% overlapping averaging validates options, lowers noise variance, and skips double-EMA",
    () => {
        assert.throws(() => normalizeFftOptions({ welch: "yes" }), { code: "CHART_FFT_INVALID" });
        assert.throws(() => normalizeFftOptions({ welchTarget: 8 }), { code: "CHART_FFT_INVALID" });
        assert.throws(() => normalizeFftOptions({ welch: true, welchTarget: 1 }), { code: "CHART_FFT_INVALID" });
        assert.throws(() => normalizeFftOptions({ welch: true, welchTarget: 65 }), { code: "CHART_FFT_INVALID" });
        assert.deepStrictEqual(normalizeFftOptions({ welch: true, welchTarget: 8 }), {
            fftSize: "auto",
            window: "hann",
            removeDc: true,
            sourceMode: "viewport",
            maxPoints: 65536,
            welch: true,
            welchTarget: 8
        });
        assert.strictEqual(fftReadLimit({ fftSize: 4096, maxPoints: 65536, welch: true }), 65536);
        assert.strictEqual(fftReadLimit({ fftSize: 4096, maxPoints: 65536, welch: false }), 8192);

        // Deterministic Box-Muller white noise (sigma = 1) + weak 125 Hz tone across 60,000 samples at 1 kHz.
        const len = 60000;
        const times = Float64Array.from({ length: len }, (_, i) => i);
        const values = new Float64Array(len);
        let s = 0xdeadbeef;
        const rand = () => {
            s = (s * 1664525 + 1013904223) >>> 0;
            return (s + 1) / 4294967297;
        };
        for (let i = 0; i < len; i += 2) {
            const u1 = rand();
            const u2 = rand();
            const r = Math.sqrt(-2 * Math.log(u1));
            const g0 = r * Math.cos(2 * Math.PI * u2);
            const g1 = r * Math.sin(2 * Math.PI * u2);
            values[i] = g0 + 0.15 * Math.sin((2 * Math.PI * 125 * i) / 1000);
            if (i + 1 < len) values[i + 1] = g1 + 0.15 * Math.sin((2 * Math.PI * 125 * (i + 1)) / 1000);
        }
        const raw = { name: "noisy", item: { type: "f64" }, times, values };
        const single = computeSeriesFft(raw, { fftSize: 4096, window: "hann" });
        const welch = computeSeriesFft(raw, { fftSize: 4096, window: "hann", welch: true });
        assert.strictEqual(single.welchSegments, undefined);
        assert.strictEqual(welch.welchSegments, 28);
        assert.strictEqual(welch.sampleCount, 59392);
        assert.strictEqual(welch.zeroPadded, false);
        assert.strictEqual(welch.analysisRange.max - welch.analysisRange.min, 59391);
        assert(Math.abs(welch.peaks[0].freqHz - 125) < 0.5);
        assert(Math.abs(welch.peaks[0].amplitude - 0.15) < 0.02);

        const stdRange = (mags) => {
            let sum = 0;
            let sum2 = 0;
            const from = 800;
            const to = 1800;
            for (let k = from; k < to; k++) {
                const p = mags[k] * mags[k];
                sum += p;
                sum2 += p * p;
            }
            const n = to - from;
            const mean = sum / n;
            return Math.sqrt(Math.max(0, sum2 / n - mean * mean));
        };
        assert(stdRange(welch.magnitudes) * 3 < stdRange(single.magnitudes), "Welch cuts spectral power variance >3x");

        // Auto-Welch sizing partitions an 8192-sample static capture into overlapping segments.
        const autoWelch = computeSeriesFft(
            { name: "noisy", item: { type: "f64" }, times: times.subarray(0, 8192), values: values.subarray(0, 8192) },
            { fftSize: "auto", window: "hann", welch: true, welchTarget: 8 }
        );
        assert.strictEqual(autoWelch.fftSize, 1024);
        assert.strictEqual(autoWelch.welchSegments, 15);
        assert.strictEqual(autoWelch.sampleCount, 8192);

        // Accumulator passes pre-averaged Welch spectrum directly without double-EMA, while still honoring Peak Hold.
        const acc = fftAnalysis.createTraceAccumulator({ now: () => 1000 });
        const [out] = acc.update([welch], { averageCount: 8, peakHoldMode: "hold" });
        assert.strictEqual(out.displayPower, null);
        assert.strictEqual(out.displayMagnitudes, welch.magnitudes);
        assert(out.peakHoldMagnitudes instanceof Float64Array);
    }
);

scenario("DSP-5: Blackman-Harris window, dynamic dB floor, dBc carrier normalization, and ENBW-calibrated PSD", () => {
    assert(WINDOWS.includes("blackmanharris"));
    // Verify Blackman-Harris sidelobe floor (< -90 dB) and analytical ENBW match.
    const N = 1024;
    let sumW = 0;
    let sumW2 = 0;
    for (let i = 0; i < N; i++) {
        const c = Math.cos((2 * Math.PI * i) / N);
        const c2 = 2 * c * c - 1;
        const c3 = 4 * c * c * c - 3 * c;
        const w = 0.35875 - 0.48829 * c + 0.14128 * c2 - 0.01168 * c3;
        sumW += w;
        sumW2 += w * w;
    }
    const numericalEnbw = (N * sumW2) / (sumW * sumW);
    assert(Math.abs(WINDOW_ENBW.blackmanharris - numericalEnbw) < 1e-12);
    const tone = wave(N, 1, (t) => Math.sin((2 * Math.PI * 64 * t) / N));
    const bh = computeSeriesFft(tone, { fftSize: N, window: "blackmanharris" });
    let farMax = 0;
    for (let k = 1; k < bh.magnitudes.length - 1; k++) {
        if (Math.abs(k - 64) >= 5 && bh.magnitudes[k] > farMax) farMax = bh.magnitudes[k];
    }
    assert(20 * Math.log10(farMax / bh.magnitudes[64]) < -90, "Blackman-Harris far sidelobes < -90 dB");

    // Dynamic dB floor extends to MIN_DB_FLOOR (-200 dB) for weak signals and stays at -120 dB for normal/large ones.
    assert.strictEqual(MIN_DB_FLOOR, -200);
    assert.strictEqual(dynamicDbFloor(0), -120);
    assert.strictEqual(dynamicDbFloor(40), -120);
    assert.strictEqual(dynamicDbFloor(-40), -160);
    assert.strictEqual(dynamicDbFloor(-80), -200);
    assert.strictEqual(dynamicDbFloor(-150), -200);
    assert.strictEqual(dynamicDbFloor(-Infinity), -120);

    // dBc transform normalizes carrier P1 to 0 dBc regardless of channel gain.
    const dual = computeSeriesFft(
        wave(
            1024,
            1,
            (t) => 2 * Math.sin((2 * Math.PI * 64 * t) / 1024) + 0.2 * Math.sin((2 * Math.PI * 128 * t) / 1024)
        ),
        { fftSize: 1024, window: "hann" }
    );
    for (const gain of [1, 10]) {
        const tx = fftAnalysis.yModeTransform(dual, gain, "dbc");
        assert.strictEqual(tx.isLogY, true);
        const carrierDb = toDb(scaleAmplitude(dual.magnitudes[64], tx.effGain, tx.rms, false));
        const harmDb = toDb(scaleAmplitude(dual.magnitudes[128], tx.effGain, tx.rms, false));
        assert(Math.abs(carrierDb) < 1e-9, "carrier sits at 0 dBc");
        assert(Math.abs(harmDb - -20) < 1e-6, "2nd harmonic sits at -20 dBc");
    }

    // PSD (dB/Hz) is invariant across windows and zero-padding for unit-variance white noise at fs = 1000 Hz.
    // True one-sided PSD = 2 * sigma^2 / fs = 0.002 = -26.9897 dB/Hz.
    const expectedPsdDb = 10 * Math.log10(2 / 1000);
    const len = 32768;
    const times = Float64Array.from({ length: len }, (_, i) => i);
    const noise = new Float64Array(len);
    let seed = 0x51a7c0de;
    const nextU = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return (seed + 1) / 4294967297;
    };
    for (let i = 0; i < len; i += 2) {
        const r = Math.sqrt(-2 * Math.log(nextU()));
        const theta = 2 * Math.PI * nextU();
        noise[i] = r * Math.cos(theta);
        noise[i + 1] = r * Math.sin(theta);
    }
    const rawNoise = { name: "wn", item: { type: "f64" }, times, values: noise };
    for (const window of ["rect", "hann", "blackmanharris", "flattop"]) {
        const res = computeSeriesFft(rawNoise, { fftSize: 1024, window, welch: true });
        assert(psdBandwidthHz(res) > 0);
        const tx = fftAnalysis.yModeTransform(res, 1, "psd");
        let meanPsd = 0;
        const bins = res.magnitudes.length - 2;
        for (let k = 1; k <= bins; k++) {
            const a = scaleAmplitude(res.magnitudes[k], tx.effGain, tx.rms, false);
            meanPsd += a * a;
        }
        const measDb = 10 * Math.log10(meanPsd / bins);
        assert(
            Math.abs(measDb - expectedPsdDb) < 0.5,
            `${window} Welch PSD=${measDb.toFixed(2)} vs ${expectedPsdDb.toFixed(2)}`
        );
    }
    // Zero-padded PSD also calibrates using active sampleCount (not padded fftSize).
    const zRes = computeSeriesFft(
        { name: "wn", item: { type: "f64" }, times: times.subarray(0, 2048), values: noise.subarray(0, 2048) },
        { fftSize: 8192, window: "hann" }
    );
    const zTx = fftAnalysis.yModeTransform(zRes, 1, "psd");
    let zMean = 0;
    const zBins = zRes.magnitudes.length - 2;
    for (let k = 1; k <= zBins; k++) {
        const a = scaleAmplitude(zRes.magnitudes[k], zTx.effGain, zTx.rms, false);
        zMean += a * a;
    }
    assert(Math.abs(10 * Math.log10(zMean / zBins) - expectedPsdDb) < 0.8, "zero-padded PSD matches 2*sigma^2/fs");

    // Formatting and marker report for dBc, PSD, and Welch metadata.
    assert.strictEqual(fftAnalysis.formatAmplitude(-20, "dbc"), "-20 dBc");
    assert.strictEqual(fftAnalysis.formatAmplitude(-26.99, "psd"), "-26.99 dB/Hz");
    const report = fftAnalysis.formatMarkerReport(
        {
            name: "sig",
            sampleRateHz: 1000,
            df: 1000 / 1024,
            sampleCount: 16384,
            fftSize: 1024,
            welchSegments: 31,
            window: "blackmanharris",
            peaks: [{ bin: 64, freqHz: 62.5, amplitude: 2 }]
        },
        "sig",
        [
            { freqHz: 62.5, bin: 64, amplitude: 1, db: 0 },
            { freqHz: 125, bin: 128, amplitude: 0.1, db: -20 }
        ],
        "dbc"
    );
    assert.match(report, /Welch 31×/);
    assert.match(report, /ENBW 2\.00 bins/);
    assert.match(report, /0 dBc/);
    assert.match(report, /-20 dBc/);
    assert.match(report, /Δ -20 dB/);
});
