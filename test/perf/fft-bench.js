"use strict";
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { performance } = require("perf_hooks");
const engine = require("../../src/webview/liveWatch/fftEngine");
const analysis = require("../../src/webview/liveWatch/fftAnalysis");
const fftChart = require("../../src/webview/liveWatch/fftChart");
const { ArchiveChartHistoryStore } = require("../../src/services/archiveChartHistoryStore");
const { ArchiveEncoder, FILE_HEADER } = require("../../src/services/samplingArchiveFormat");
const { ChartHistoryService } = require("../../src/services/chartHistoryService");

function bench(name, iters, fn) {
    for (let i = 0; i < Math.min(3, iters); i++) fn();
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) fn();
    const ms = (performance.now() - t0) / iters;
    console.log(name.padEnd(56), ms.toFixed(3), "ms");
    return ms;
}

async function benchAsync(name, iters, fn) {
    await fn();
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) await fn();
    const ms = (performance.now() - t0) / iters;
    console.log(name.padEnd(56), ms.toFixed(3), "ms");
    return ms;
}

async function main() {
    const N = 65536;
    const cleanTimes = Float64Array.from({ length: N }, (_, i) => i * 0.1);
    const exactStepTimes = Float64Array.from({ length: N }, (_, i) => i);
    const cleanVals = Float64Array.from(
        { length: N },
        (_, i) => 3 * Math.sin((2 * Math.PI * i) / 32) + 0.5 * Math.cos((2 * Math.PI * i) / 7)
    );
    const present = new Uint8Array(N).fill(1);
    const cleanRaw = { name: "x", item: { type: "f32" }, times: exactStepTimes, values: cleanVals, present };
    const subMsRaw = { name: "x", item: { type: "f32" }, times: cleanTimes, values: cleanVals, present };

    const jitterTimes = new Float64Array(N);
    for (let i = 0; i < N; i++) jitterTimes[i] = i + (((i * 2654435761) >>> 0) % 1000) * 0.00008;
    const jitterRaw = { name: "x", item: { type: "f32" }, times: jitterTimes, values: cleanVals, present };
    const gapRaw = { ...jitterRaw, gaps: Uint32Array.of(10) };

    const base = 18446744073709550000n;
    const u64Vals = new Float64Array(N).fill(Number(base));
    const u64Texts = Array.from({ length: N }, (_, i) => [
        i,
        String(base + BigInt(Math.round(100 * Math.sin(i / 10))))
    ]);
    const u64Raw = {
        name: "u",
        item: { type: "u64" },
        times: exactStepTimes,
        values: u64Vals,
        present,
        texts: u64Texts
    };
    const u64Short = {
        ...u64Raw,
        times: exactStepTimes.subarray(0, 60000),
        values: u64Vals.subarray(0, 60000),
        present: present.subarray(0, 60000),
        texts: u64Texts.slice(0, 60000)
    };

    const coldStart = performance.now();
    engine.computeSeriesFft(cleanRaw, { fftSize: N, window: "hann" });
    console.log(
        "Cold first computeSeriesFft (plan+win+fft, N=65536)".padEnd(56),
        (performance.now() - coldStart).toFixed(3),
        "ms"
    );

    console.log("\n=== computeSeriesFft (N=65536) ===");
    bench("clean f32 exact dt (hann)", 30, () => engine.computeSeriesFft(cleanRaw, { fftSize: N, window: "hann" }));
    bench("clean f32 sub-ms dt (hann)", 30, () => engine.computeSeriesFft(subMsRaw, { fftSize: N, window: "hann" }));
    bench("clean f32 exact dt (rect)", 30, () => engine.computeSeriesFft(cleanRaw, { fftSize: N, window: "rect" }));
    bench("jittered f32 (hann)", 30, () => engine.computeSeriesFft(jitterRaw, { fftSize: N, window: "hann" }));
    bench("jittered + 1 gap f32 (hann)", 30, () => engine.computeSeriesFft(gapRaw, { fftSize: N, window: "hann" }));
    bench("jittered 65536 raw -> fftSize=1024", 30, () =>
        engine.computeSeriesFft(jitterRaw, { fftSize: 1024, window: "hann" })
    );
    bench("u64 + texts (hann, removeDc=true)", 20, () =>
        engine.computeSeriesFft(u64Raw, { fftSize: N, window: "hann", removeDc: true })
    );
    bench("u64 + texts + removeDc=false + zeroPad (60k->64k)", 20, () =>
        engine.computeSeriesFft(u64Short, { fftSize: N, window: "hann", removeDc: false })
    );

    console.log("\n=== Frontend fftAnalysis (N=65536, 32769 bins, pw=800) ===");
    const res = engine.computeSeriesFft(cleanRaw, { fftSize: N, window: "hann" });
    const mags = res.magnitudes;
    bench("summarize + project (linear X, dB Y)", 50, () =>
        analysis.decimateCurveCoords(
            0,
            mags.length - 1,
            res.df,
            false,
            mags,
            1,
            false,
            true,
            -120,
            0,
            res.nyquistHz,
            10,
            130,
            64,
            16,
            800,
            300
        )
    );
    bench("summarize + project (log X, dB Y)", 50, () =>
        analysis.decimateCurveCoords(
            1,
            mags.length - 1,
            res.df,
            true,
            mags,
            1,
            false,
            true,
            -120,
            Math.log10(res.df),
            Math.log10(res.nyquistHz) - Math.log10(res.df),
            10,
            130,
            64,
            16,
            800,
            300
        )
    );
    const acc = analysis.createTraceAccumulator();
    let frameId = 0;
    bench("accumulator.update (avg=8 + peakHold=hold)", 50, () => {
        frameId++;
        acc.update([{ ...res, analysisRange: { min: frameId, max: frameId + 1000 } }], {
            averageCount: 8,
            peakHoldMode: "hold"
        });
    });

    console.log("\n=== Worker end-to-end (1 / 4 / 8 channels, N=65536) ===");
    const service = new ChartHistoryService();
    try {
        const names = Array.from({ length: 8 }, (_, c) => "ch" + c);
        await service.request("configure", ["bench", names.map((name) => ({ name, type: "f32" })), 0]);
        for (let offset = 0; offset < N; offset += 4096) {
            const batch = [];
            for (let i = offset; i < offset + 4096; i++) {
                const t = i + 1;
                const v = cleanVals[i];
                for (let c = 0; c < 8; c++) batch.push({ name: names[c], t, value: v + c * 0.1 });
            }
            await service.request("append", ["bench", batch, offset + 4096]);
        }
        const range = { min: 1, max: N };
        await benchAsync("Worker FFT 1ch x 8192 (inline, 8192 input)", 20, () =>
            service.request("fft", ["bench", names.slice(0, 1), range, { fftSize: 8192, maxPoints: 8192 }])
        );
        await benchAsync("Worker FFT 1ch x 65536 (offload hot)", 10, () =>
            service.request("fft", ["bench", names.slice(0, 1), range, { fftSize: 65536 }])
        );
        await benchAsync("Worker FFT 4ch x 65536 (pool hot)", 5, () =>
            service.request("fft", ["bench", names.slice(0, 4), range, { fftSize: 65536 }])
        );
        await benchAsync("Worker FFT 8ch x 65536 (pool hot)", 5, () =>
            service.request("fft", ["bench", names, range, { fftSize: 65536 }])
        );
    } finally {
        await service.dispose();
    }

    console.log("\n=== Frontend fftChart.paint (8ch x N=65536, base build vs hover blit) ===");
    function makeMockCtx() {
        let lineTos = 0;
        const noop = () => {};
        const ctx = {
            save: noop,
            restore: noop,
            setTransform: noop,
            clearRect: noop,
            beginPath: noop,
            closePath: noop,
            moveTo: noop,
            lineTo: () => {
                lineTos++;
            },
            quadraticCurveTo: noop,
            rect: noop,
            clip: noop,
            arc: noop,
            stroke: noop,
            fill: noop,
            fillRect: noop,
            strokeRect: noop,
            fillText: noop,
            setLineDash: noop,
            drawImage: noop,
            measureText: (s) => ({ width: String(s).length * 7 }),
            createLinearGradient: () => ({ addColorStop: noop }),
            getLineTos: () => lineTos,
            resetLineTos: () => {
                lineTos = 0;
            }
        };
        return ctx;
    }
    function makeMockCanvas(w, h) {
        const ctx = makeMockCtx();
        return {
            clientWidth: w,
            clientHeight: h,
            width: w,
            height: h,
            getContext: () => ctx,
            ownerDocument: { createElement: () => makeMockCanvas(w, h) }
        };
    }
    const eightSeries = Array.from({ length: 8 }, (_, c) => ({ ...res, name: "ch" + c }));
    const chartAnalysis = {
        getPlotPadL: () => 64,
        getGain: () => 1,
        styleFor: (name) => ({ color: "#4fc1ff", line: "solid", name }),
        displayName: (name) => name,
        getThemeStyle: () => ({ key: "dark", fontFamily: "sans-serif", getPropertyValue: () => "#ccc" })
    };
    const chartCanvas = makeMockCanvas(900, 320);
    const chartState = {
        xScale: "log",
        yMode: "db",
        autoY: true,
        focusedName: "ch0",
        showPeaks: true,
        showHarmonics: false,
        snapPeak: true,
        markers: [],
        pointer: { x: 240, y: 120 },
        renderCache: null
    };
    bench("fftChart.paint 8ch full rebuild (data+base+overlay)", 20, () => {
        chartState.renderCache = null;
        fftChart.paint(chartCanvas, eightSeries, chartAnalysis, chartState, 2);
    });
    fftChart.paint(chartCanvas, eightSeries, chartAnalysis, chartState, 2);
    bench("fftChart.paint 8ch hover blit (cached base layer)", 100, () => {
        chartState.pointer = { x: 240 + (frameId++ % 300), y: 120 };
        fftChart.paint(chartCanvas, eightSeries, chartAnalysis, chartState, 2);
    });

    console.log("\n=== Archive queryRaw / queryRawBatch (100k archived rows) ===");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fft-bench-"));
    try {
        const dataPath = path.join(dir, "samples.bin");
        const enc = new ArchiveEncoder();
        const chunks = [FILE_HEADER];
        for (let i = 0; i < 100000; i++) {
            chunks.push(
                enc.encodeRow({
                    scope: "p",
                    generation: 0,
                    t: i + 1,
                    values: [{ key: "x [f32]", text: String(Math.fround(Math.sin(i / 10))), identity: "id" }]
                })
            );
        }
        const buf = Buffer.concat(chunks);
        await fs.writeFile(dataPath, buf);
        const store = new ArchiveChartHistoryStore();
        store.configure("p", [{ name: "x", type: "f32", address: 0 }], 0);
        // Set identical identity for archive match.
        store._scope("p").series.get("x").identity = "id";
        await store.archiveProgress({ dataPath, bytes: buf.length });
        await benchAsync("archiveRawRange 1ch x 2048 pts from 100k archive", 10, () =>
            store.archiveRawRange("p", ["x"], { min: 1, max: 100000 }, { maxPoints: 2048 })
        );
        await benchAsync("archiveRawRange 1ch x 65536 pts from 100k archive", 5, () =>
            store.archiveRawRange("p", ["x"], { min: 1, max: 100000 }, { maxPoints: 65536 })
        );

        // 8-channel interleaved 65536-row archive (> 4 MiB wire bytes)
        const multiPath = path.join(dir, "multi.bin");
        const enc8 = new ArchiveEncoder();
        const chNames = Array.from({ length: 8 }, (_, c) => "ch" + c);
        const chItems = chNames.map((name, c) => ({ name, type: "f32", address: c * 4 }));
        const chIds = chItems.map((it) => JSON.stringify([it.type, it.address, it.bitOffset, it.bitSize]));
        const multiChunks = [FILE_HEADER];
        for (let i = 0; i < 65536; i++) {
            const values = chNames.map((name, c) => ({
                key: `${name} [f32]`,
                text: String(Math.fround(Math.sin((i + c) / 10))),
                identity: chIds[c]
            }));
            multiChunks.push(enc8.encodeRow({ scope: "p", generation: 0, t: i + 1, values }));
        }
        const multiBuf = Buffer.concat(multiChunks);
        await fs.writeFile(multiPath, multiBuf);
        const multiStore = new ArchiveChartHistoryStore();
        multiStore.configure("p", chItems, 0);
        await multiStore.archiveProgress({ dataPath: multiPath, bytes: multiBuf.length });
        await benchAsync("archiveRawRange 8ch x 65536 (batched, warm cache)", 5, () =>
            multiStore.archiveRawRange("p", chNames, { min: 1, max: 65536 }, { maxPoints: 65536 })
        );
        // Cold disk pass (flush LRU cache each iteration)
        const tCold0 = performance.now();
        multiStore.archive.cache.clear();
        multiStore.archive.cacheBytes = 0;
        const rawBefore = multiStore.archive.stats.rawBytes;
        await multiStore.archiveRawRange("p", chNames, { min: 1, max: 65536 }, { maxPoints: 65536 });
        const rawDelta = multiStore.archive.stats.rawBytes - rawBefore;
        console.log(
            "archiveRawRange 8ch x 65536 (cold disk, single pass)".padEnd(56),
            (performance.now() - tCold0).toFixed(3),
            "ms",
            `(disk=${(rawDelta / 1024 / 1024).toFixed(2)} MiB / file=${(multiBuf.length / 1024 / 1024).toFixed(2)} MiB)`
        );
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
