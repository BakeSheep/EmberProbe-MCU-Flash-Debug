"use strict";
// Opt-in software benchmark; --browser-html emits the same scenarios for real Canvas.
const fs = require("fs");
const path = require("path");
const { ChartHistoryStore } = require("../../src/services/chartHistoryStore");
const chartTransport = require("../../src/webview/liveWatch/chartTransport");
const { render } = require("../helpers/render-webview");
const { getLiveWatchContent } = require("../../src/liveWatchView");
function run(w, state, Store, transport, channels, seconds) {
    const store = new Store();
    const items = Array.from({ length: channels }, (_, i) => ({ name: "channel" + i, type: "f32" }));
    store.configure("bench", items);
    for (let i = 0; i <= seconds * 200; i++)
        store.append(
            "bench",
            items.map((item, c) => ({
                name: item.name,
                value: Math.sin(i * 0.023 + c) * 10 + c * 25,
                t: 1000000 + i * 5
            })),
            1000000 + i * 5
        );
    state.watch = items;
    state.hidden = {};
    w.renderVars();
    state.remoteHistory.status = store.status("bench");
    state.remoteHistory.liveStatus = state.remoteHistory.status;
    w.chartState.bounds = state.remoteHistory.status.bounds;
    w.chartState.follow = false;
    w.samplingOrigin = 1000000;
    const result = { channels, seconds, bufferMiB: store.bytes / 1048576, scenarios: [] };
    const quantiles = (values) => {
        values.sort((a, b) => a - b);
        return { medianMs: values[Math.floor(values.length / 2)], p95Ms: values[Math.ceil(values.length * 0.95) - 1] };
    };
    for (const visible of [channels, 1])
        for (const span of [30, seconds]) {
            state.hidden = Object.fromEntries(items.slice(visible).map((item) => [item.name, true]));
            const range = { min: 1000000 + (seconds - span) * 1000, max: 1000000 + seconds * 1000 };
            w.chartState.x = range;
            const backend = [],
                frontend = [],
                legacyTransport = [],
                packedTransport = [],
                panCached = [],
                panRebuild = [];
            let legacyBytes = 0,
                packedBytes = 0;
            for (let frame = 0; frame < 16; frame++) {
                const start = performance.now();
                const viewport = store.viewport(
                    "bench",
                    items.slice(0, visible).map((item) => item.name),
                    range,
                    w.document.getElementById("chart").clientWidth
                );
                const computed = performance.now();
                state.remoteHistory.view = {
                    series: viewport.series,
                    range,
                    width: w.document.getElementById("chart").clientWidth,
                    configKey: w.chartHistoryConfig().configKey,
                    revision: viewport.revision,
                    receivedAt: w.performance.now()
                };
                state.remoteHistory.inFlight = { requestId: -1 };
                state.dirty = true;
                w.chartState.fastDirty = true;
                w.draw(1000 + frame * 100);
                const drawn = performance.now();
                const legacyStart = performance.now();
                JSON.parse(JSON.stringify(structuredClone(viewport)));
                const legacyEnd = performance.now();
                const packedStart = performance.now();
                const encoded = transport.encodeViewport(viewport);
                const packedReply = structuredClone(encoded.message, { transfer: encoded.transfer });
                transport.decodeViewport(packedReply.series);
                const packedEnd = performance.now();
                if (frame === 0) {
                    const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
                    legacyBytes = bytes(viewport);
                    // Binary column bytes plus JSON metadata/texts; never stringify the numeric columns.
                    const metadata = {
                        ...packedReply,
                        series: packedReply.series.map(({ name, item, texts }) => ({ name, item, texts }))
                    };
                    packedBytes =
                        bytes(metadata) +
                        packedReply.series.reduce(
                            (sum, entry) =>
                                sum +
                                entry.t.byteLength +
                                entry.v.byteLength +
                                entry.ends.byteLength +
                                entry.visibleCounts.byteLength,
                            0
                        );
                }
                if (frame >= 4) {
                    backend.push(computed - start);
                    frontend.push(drawn - computed);
                    legacyTransport.push(legacyEnd - legacyStart);
                    packedTransport.push(packedEnd - packedStart);
                }
            }
            // Hold data and y scale fixed; advance inside the forward-only follow cache.
            // Compare the same translation with and without the geometry cache (Canvas is stubbed in Node).
            w.chartState.autoY = false;
            w.running = w.chartState.follow = true;
            w.chartState.smoothCommit = (w.chartState.smoothCommit || 0) + 1;
            for (let frame = 0; frame < 16; frame++) {
                const shift = (frame - 16) * 20;
                w.chartState.x = { min: range.min + shift, max: range.max + shift };
                w.chartState.followClock = {
                    key: w.chartHistoryConfig().configKey,
                    span: span * 1000,
                    time: w.chartState.x.max,
                    // Pin both draws to this step. Wall time during a slow draw must not
                    // advance the display clock past the next scripted 20 ms translation.
                    dataMax: w.chartState.x.max,
                    interval: 80,
                    committedAt: w.performance.now(),
                    frameAt: w.performance.now()
                };
                state.dirty = w.chartState.fastDirty = true;
                const geometry = w.chartState.curveGeometry;
                let start = performance.now();
                w.draw(3000 + frame * 200);
                const cached = performance.now() - start;
                if (frame >= 4 && w.chartState.curveGeometry !== geometry)
                    throw new Error("Pan benchmark unexpectedly rebuilt cached geometry");
                w.chartState.curveGeometry = null;
                state.dirty = w.chartState.fastDirty = true;
                start = performance.now();
                w.draw(3100 + frame * 200);
                const rebuild = performance.now() - start;
                if (frame >= 4) {
                    panCached.push(cached);
                    panRebuild.push(rebuild);
                }
            }
            w.chartState.autoY = true;
            w.running = w.chartState.follow = false;
            result.scenarios.push({
                visible,
                span,
                backend: quantiles(backend),
                frontend: quantiles(frontend),
                pan: { cached: quantiles(panCached), rebuild: quantiles(panRebuild) },
                transport: {
                    legacy: { ...quantiles(legacyTransport), bytes: legacyBytes },
                    packed: { ...quantiles(packedTransport), bytes: packedBytes }
                },
                geometryPoints: w.chartState.curveGeometry.value.reduce((count, series) => count + series.xs.length, 0)
            });
        }
    return result;
}
const scenarios = [3, 10].flatMap((channels) => [1200, 1800].map((seconds) => ({ channels, seconds })));
if (process.argv.includes("--browser-html")) {
    const html = getLiveWatchContent({ frequencyHz: 200 }, "en");
    const nonce = /<script nonce="([^"]+)"/.exec(html)?.[1];
    const storeCode = fs
        .readFileSync(path.join(__dirname, "../../src/services/chartHistoryStore.js"), "utf8")
        .replace("module.exports =", "window.BenchHistory =");
    const code = `${storeCode}\nconst benchRun=${run.toString()};
        const report=document.createElement('pre');report.id='layeredBenchResults';
        report.style.cssText='position:fixed;inset:0;z-index:1000;background:white;color:black;overflow:auto;padding:20px';document.body.append(report);
        (async()=>{ const results=[];for(const s of ${JSON.stringify(scenarios)}){
            report.textContent='Running '+JSON.stringify(s);await new Promise(r=>setTimeout(r,20));
            results.push(benchRun(window,state,window.BenchHistory.ChartHistoryStore,window.EmberProbeChartTransport,s.channels,s.seconds));
        } report.dataset.complete='true'; report.textContent=JSON.stringify({userAgent:navigator.userAgent,results},null,2);
        })().catch(e=>{report.dataset.complete='error';report.textContent=e.stack;});`;
    const output = path.resolve(__dirname, "../../test-results/layered-bench.html");
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(
        output,
        html.replace("</body>", `${nonce ? '<script nonce="' + nonce + '">' : "<script>"}${code}</script></body>`)
    );
    console.log(output);
} else {
    const results = scenarios.map(({ channels, seconds }) => {
        const page = render(getLiveWatchContent({ frequencyHz: 200 }, "en"));
        try {
            Object.defineProperties(page.document.getElementById("chart"), {
                clientWidth: { value: 900 },
                clientHeight: { value: 500 }
            });
            return run(page.window, page.window.eval("state"), ChartHistoryStore, chartTransport, channels, seconds);
        } finally {
            page.close();
        }
    });
    console.log(JSON.stringify({ node: process.version, canvas: "JSDOM stub", results }, null, 2));
}
