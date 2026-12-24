"use strict";
const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const {
    computeSeriesFft,
    WINDOWS,
    normalizeFftOptions,
    toDb,
    scaleAmplitude
} = require("../src/webview/liveWatch/fftEngine");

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
        { window: "bad" },
        { removeDc: 1 },
        { sourceMode: "all" },
        { maxPoints: 0 },
        { maxPoints: 65537 },
        { maxPoints: 1.5 }
    ])
        assert.throws(() => normalizeFftOptions(options), { code: "CHART_FFT_INVALID" });
});

scenario("Resampling reports a clipped uniform grid even when raw input fits", () => {
    const raw = wave(60000);
    raw.times = raw.times.map((t) => t + Math.floor(t / 4));
    const result = computeSeriesFft(raw);
    assert(result.resampled && result.truncated);
    assert.equal(result.sampleCount, 65536);
});
