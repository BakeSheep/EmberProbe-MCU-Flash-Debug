"use strict";
const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { csvHeaderField } = require("../src/services/samplingArchive");
const { snapshot, prepare } = require("../src/webview/liveWatch/fftCsv");
const { MAX_FFT_POINTS, MAX_FFT_SERIES } = require("../src/webview/liveWatch/fftEngine");

function frame(overrides = {}) {
    const s = {
        name: "ch",
        fftSize: 16,
        sampleCount: 16,
        sampleRateHz: 32,
        window: "rect",
        removeDc: false,
        peaks: [{ bin: 1 }],
        magnitudes: Float32Array.of(3, 2, 1, 0, 0, 0, 0, 0, 4),
        ...overrides
    };
    return snapshot(
        [s],
        "ch",
        {
            geometry: { x: { min: Math.log10(2), max: Math.log10(4) }, log: true },
            peakHoldMode: "hold",
            yMode: "linear",
            averageCount: 4
        },
        { displayName: (name) => name, getGain: () => -2 }
    );
}

function lines(series, options = {}) {
    const plan = prepare({ series, parameters: false, unit: "linear", ...options }, csvHeaderField);
    const csv = [...plan.chunks()].join("");
    assert(csv.startsWith("\uFEFF") && csv.endsWith("\r\n"));
    return csv.slice(1, -2).split("\r\n");
}

scenario("FFT export freezes averaged power and peak hold before live buffers advance", () => {
    const displayPower = Float64Array.of(0, 4, 1, 0, 0, 0, 0, 0, 0);
    const peakHoldPower = Float64Array.of(0, 9, 4, 0, 0, 0, 0, 0, 0);
    const { series, visible } = frame({ displayPower, peakHoldPower });
    displayPower.fill(0);
    peakHoldPower.fill(0);
    const [meta, ...rows] = lines(series, { range: visible, parameters: true });
    assert.match(meta, /^# FFT,ch,sample_rate_Hz=32,fft_size=16,samples=16,bin_width_Hz=2,.*gain=-2,live_average=4/);
    assert.deepEqual(rows, ["Frequency_Hz,ch_Peak,ch_Hold_Peak", "2,4,6", "4,2,4"]);
});

scenario("Frequency bins use chart scaling, including RMS edges, dBc reference outside crop and PSD bandwidth", () => {
    const { series } = frame();
    const rms = lines(series, { unit: "rms" });
    assert.equal(rms[1], "0,6");
    assert.equal(rms.at(-1), "16,8");
    assert.equal(rms[2], "2," + 4 / Math.SQRT2);
    const value = (unit, freq) => Number(lines(series, { unit, range: { min: freq, max: freq } })[1].split(",")[1]);
    assert.equal(value("dbc", 2), 0);
    assert.equal(value("dbc", 4), 20 * Math.log10(0.5));
    assert.equal(value("db", 2), 20 * Math.log10(4));
    assert(Math.abs(value("psd", 2) - 20 * Math.log10(2)) < 1e-10);
    assert.equal(lines(series, { unit: "db", floorDb: -150 })[4], "6,-150");
});

scenario("Equal grids share Hz, unequal grids have paired columns with empty tails and safe labels", () => {
    const [s] = frame().series;
    assert.equal(lines([s, s])[0], "Frequency_Hz,ch_Peak,ch (2)_Peak");
    const other = { ...s, displayName: '=a,"b"', sampleRateHz: 64, magnitudes: Array.from(s.magnitudes) };
    const rows = lines([s, other], { range: { min: 2, max: 6 } });
    assert.equal(rows[0], 'ch_Frequency_Hz,ch_Peak,"\'=a,""b""_Frequency_Hz","\'=a,""b""_Peak"');
    assert.deepEqual(rows.slice(1), ["2,4,4,4", "4,2,,", "6,0,,"]);
});

scenario("FFT CSV validates payload size, channel metadata and numeric cells before saving", () => {
    const [s] = frame().series;
    for (const bad of [
        { magnitudes: [1] },
        { hold: Array(9).fill("=1") },
        { gain: Infinity },
        { sampleRateHz: 0 },
        { window: "bad" },
        { fftSize: 17 },
        { peakBin: 9 },
        { magnitudes: Array(9).fill(NaN) }
    ])
        assert.throws(() => lines([{ ...s, ...bad }]), /Invalid FFT series/);
    assert.throws(() => lines(Array(MAX_FFT_SERIES + 1).fill(s)), /Invalid FFT/);
    assert.throws(() => lines([s], { unit: "__proto__" }), /Invalid FFT/);
    assert.throws(() => lines([s], { range: { min: 4, max: 1 } }), /Invalid FFT/);
    assert.throws(() => lines([s], { range: { min: 1, max: 1 } }), /No FFT bins/);
});

scenario("Largest FFT keeps every single-sided bin across CSV batch boundaries", () => {
    const { series } = frame({
        fftSize: MAX_FFT_POINTS,
        sampleRateHz: MAX_FFT_POINTS,
        magnitudes: new Float64Array(MAX_FFT_POINTS / 2 + 1)
    });
    const rows = lines(series);
    assert.equal(rows.length, 32770);
    assert.equal(rows.at(-1), "32768,0");
});
