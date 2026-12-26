"use strict";
// The panel captures an immutable frame. The host validates it and writes the selected bins in batches.
(function (root, factory) {
    if (typeof module === "object" && module.exports)
        module.exports = factory(require("./fftEngine"), require("./fftAnalysis"));
    else root.EmberProbeFftCsv = factory(root.EmberProbeFftEngine, root.EmberProbeFftAnalysis);
})(globalThis, function (engine, analysis) {
    const units = { db: "dB", dbc: "dBc", psd: "PSD_dB_per_Hz", linear: "Peak", rms: "RMS" };

    function snapshot(list, focus, state, page) {
        const g = state.geometry;
        const hz = (x) => (g.log ? 10 ** x : x);
        return {
            focus,
            unit: state.yMode,
            floorDb: state.renderCache?.floorDb ?? engine.DB_FLOOR,
            visible: g ? { min: hz(g.x.min), max: hz(g.x.max) } : null,
            series: list.map((s) => ({
                name: s.name,
                displayName: page.displayName(s.name),
                type: s.item?.typeName || s.item?.type,
                gain: page.getGain(s.name),
                window: s.window,
                removeDc: s.removeDc,
                sampleRateHz: s.sampleRateHz,
                fftSize: s.fftSize,
                sampleCount: s.sampleCount,
                welchSegments: s.welchSegments || 1,
                averageCount: s.displayPower ? state.averageCount : 1,
                peakBin: s.peaks?.[0]?.bin ?? null,
                holdMode: state.peakHoldMode,
                // Live averaging and decay update their arrays in place, even while the dialog is open.
                magnitudes: s.displayPower
                    ? Float64Array.from(s.displayPower, Math.sqrt)
                    : (s.displayMagnitudes || s.magnitudes).slice(),
                hold: s.peakHoldPower ? Float64Array.from(s.peakHoldPower, Math.sqrt) : s.peakHoldMagnitudes?.slice()
            }))
        };
    }

    function binRange(s, range) {
        const df = s.sampleRateHz / s.fftSize;
        const last = s.fftSize / 2;
        // Inverting log10 at a bin boundary can otherwise lose the first or last bin.
        const first = range ? Math.max(0, Math.ceil(range.min / df - 1e-9)) : 0;
        const end = range ? Math.min(last, Math.floor(range.max / df + 1e-9)) : last;
        return { df, first, count: Math.max(0, end - first + 1) };
    }

    function validTrace(values, length) {
        if (
            !(Array.isArray(values) || values instanceof Float32Array || values instanceof Float64Array) ||
            values.length !== length
        )
            return false;
        for (const value of values) if (!Number.isFinite(value) || value < 0) return false;
        return true;
    }

    function validate(s) {
        const size = s?.fftSize;
        const length = size / 2 + 1;
        if (
            !Number.isInteger(size) ||
            size < engine.MIN_FFT_SAMPLES ||
            size > engine.MAX_FFT_POINTS ||
            size & (size - 1) ||
            !Number.isFinite(s.sampleRateHz) ||
            !(s.sampleRateHz / size > 0) ||
            !Number.isInteger(s.sampleCount) ||
            s.sampleCount < 1 ||
            s.sampleCount > engine.MAX_FFT_POINTS ||
            !Number.isInteger(s.welchSegments) ||
            s.welchSegments < 1 ||
            s.welchSegments > engine.MAX_FFT_POINTS ||
            !analysis.AVERAGE_COUNTS.includes(s.averageCount) ||
            !engine.WINDOWS.includes(s.window) ||
            !analysis.PEAK_HOLD_MODES.includes(s.holdMode) ||
            typeof s.removeDc !== "boolean" ||
            !Number.isFinite(s.gain) ||
            typeof s.displayName !== "string" ||
            !s.displayName.trim() ||
            s.displayName.length > 4096 ||
            (s.peakBin !== null && (!Number.isInteger(s.peakBin) || s.peakBin < 0 || s.peakBin >= length)) ||
            !validTrace(s.magnitudes, length) ||
            (s.hold != null && !validTrace(s.hold, length))
        )
            throw new Error("Invalid FFT series");
    }

    function prepare({ series, unit, range, floorDb, parameters }, headerField) {
        if (
            !Array.isArray(series) ||
            !series.length ||
            series.length > engine.MAX_FFT_SERIES ||
            typeof unit !== "string" ||
            !Object.hasOwn(units, unit) ||
            typeof parameters !== "boolean" ||
            (floorDb != null &&
                (!Number.isFinite(floorDb) || floorDb < engine.MIN_DB_FLOOR || floorDb > engine.DB_FLOOR)) ||
            (range != null &&
                (!Number.isFinite(range.min) || !Number.isFinite(range.max) || range.min < 0 || range.max < range.min))
        )
            throw new Error("Invalid FFT export options");

        const channels = series.map((s) => {
            validate(s);
            const bins = binRange(s, range);
            const transform = analysis.yModeTransform(
                {
                    sampleRateHz: s.sampleRateHz,
                    fftSize: s.fftSize,
                    sampleCount: s.sampleCount,
                    window: s.window,
                    magnitudes: s.magnitudes,
                    peaks: s.peakBin === null ? [] : [{ bin: s.peakBin }]
                },
                s.gain,
                unit
            );
            return { s, ...bins, ...transform };
        });
        const rows = Math.max(...channels.map((c) => c.count));
        if (!rows) throw new Error("No FFT bins in range");
        const shared = channels.every((c) => c.df === channels[0].df && c.s.fftSize === channels[0].s.fftSize);
        const columns = [];
        const notes = [];
        const used = new Set();
        for (const { s, df, first, count, rms, effGain, isLogY } of channels) {
            const label = s.displayName.trim().replace(/[\r\n]/g, " ");
            let name = label;
            for (let n = 2; used.has(name); n++) name = label + " (" + n + ")";
            used.add(name);
            if (parameters) {
                notes.push(
                    [
                        "# FFT",
                        headerField(name),
                        "sample_rate_Hz=" + s.sampleRateHz,
                        "fft_size=" + s.fftSize,
                        "samples=" + s.sampleCount,
                        "bin_width_Hz=" + df,
                        "RBW_Hz=" + s.sampleRateHz / Math.min(s.fftSize, s.sampleCount),
                        "ENBW_Hz=" + engine.psdBandwidthHz(s),
                        "window=" + s.window,
                        "remove_dc=" + s.removeDc,
                        "gain=" + s.gain,
                        "live_average=" + s.averageCount,
                        "welch_segments=" + s.welchSegments,
                        "peak_hold=" + s.holdMode
                    ].join(",")
                );
            }
            const add = (title, value) =>
                columns.push({ title: headerField(title), cell: (i) => (i < count ? value(i + first) : "") });
            if (!shared || !columns.length) add(shared ? "Frequency_Hz" : name + "_Frequency_Hz", (bin) => bin * df);
            const trace = (values, suffix) =>
                add(name + suffix + units[unit], (bin) => {
                    const amp = engine.scaleAmplitude(values[bin], effGain, rms, bin === 0 || bin === s.fftSize / 2);
                    if (!Number.isFinite(amp)) throw new Error("Invalid FFT amplitude");
                    return isLogY ? engine.toDb(amp, floorDb ?? engine.MIN_DB_FLOOR) : amp;
                });
            trace(s.magnitudes, "_");
            if (s.hold) trace(s.hold, "_Hold_");
        }
        function* chunks() {
            yield "\uFEFF" + [...notes, columns.map((c) => c.title).join(",")].join("\r\n") + "\r\n";
            let lines = [];
            for (let i = 0; i < rows; i++) {
                lines.push(columns.map((c) => c.cell(i)).join(",") + "\r\n");
                if (lines.length === 1024) {
                    yield lines.join("");
                    lines = [];
                }
            }
            if (lines.length) yield lines.join("");
        }
        return { rows, seriesCount: channels.length, chunks };
    }
    return { snapshot, binRange, prepare };
});
