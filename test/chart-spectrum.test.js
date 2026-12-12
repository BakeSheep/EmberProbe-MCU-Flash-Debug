"use strict";

const assert = require("assert");
const { analyze } = require("../src/webview/liveWatch/spectrum");
const { ChartHistoryStore } = require("../src/services/chartHistoryStore");
const { ChartHistoryService } = require("../src/services/chartHistoryService");
const { createLivePanelHandler } = require("../src/controllers/livePanelRoutes");
const { getLiveWatchContent } = require("../src/liveWatchView");
const { chartHistoryHost } = require("./helpers/chart-history-host");
const { render } = require("./helpers/render-webview");
const { scenario } = require("./helpers/scenario");

const channel = { name: "gyro", type: "f32", address: 0x20000000, size: 4 };
const tone = (i, k, n) => Math.sin((2 * Math.PI * k * i) / n);
const signal = (n, k = 16, start = 0) =>
    Array.from({ length: n }, (_, i) => ({ name: channel.name, t: 5 * (i + start), value: 50 + 2 * tone(i, k, n) }));
const close = (a, b, tolerance = 1e-9) => assert.ok(Math.abs(a - b) < tolerance, a + " ≠ " + b);

scenario("one-sided peak amplitude removes DC and corrects for both window gains", () => {
    for (const n of [64, 128, 256, 512, 1024, 2048, 4096]) {
        const data = Float64Array.from(signal(n, 5).flatMap(({ t, value }, i) => [t, value + 0.3 * tone(i, 11, n)]));
        for (const hann of [false, true]) {
            const r = analyze(data, hann);
            assert.strictEqual(r.peak, 5);
            assert.strictEqual(r.bins.length, n / 2 + 1);
            close(r.bins[0], 0);
            close(r.bins[5], 2);
            close(r.bins[11], 0.3);
            close(r.hz, 200);
            close(r.resolution, 200 / n);
        }
    }
    const dc = new Float64Array(128);
    for (let i = 0; i < 64; i++) dc[2 * i] = i;
    assert.strictEqual(analyze(dc).peak, 0);
    for (let i = 0; i < 64; i++) dc[2 * i + 1] = 3 * (-1) ** i;
    close(analyze(dc, false).bins[32], 3);
    close(analyze(dc).bins[32], 3);
    assert.strictEqual(analyze(dc).peak, 32);
});

scenario("use actual elapsed time, handle jitter and reject broken windows", () => {
    const data = Float64Array.from(
        signal(256).flatMap((_, i) => {
            const ms = i * 10 + (i && i < 255 ? (-1) ** i : 0);
            return [1700000000000 + ms, tone(ms, 8, 2560)];
        })
    );
    const r = analyze(data);
    close(r.hz, 100);
    close(r.bins[8], 1, 0.004);
    assert.ok(r.jitter > 0.19);
    assert.strictEqual(r.peak, 8);
    assert.strictEqual(analyze(data.slice(0, 200)).issue, "size");
    data[4] = data[2];
    assert.strictEqual(analyze(data).issue, "timing");
    data[4] = 1700000000000 + 60;
    assert.strictEqual(analyze(data).issue, "gap");
    data[1] = NaN;
    assert.strictEqual(analyze(data).issue, "gap");
});

scenario("raw data crosses blocks but never crosses gaps, missing values or the watch boundary", () => {
    const store = new ChartHistoryStore();
    store.configure("p", [channel]);
    const points = signal(4200);
    store.append("p", points, points.at(-1).t);
    const raw = (size, end) => store.spectrumSamples("p", "gyro", size, end);
    assert.strictEqual(raw(4096, 4100 * 5).data[0], 25);
    assert.strictEqual(raw(64, 10).available, 3);
    assert.throws(() => raw(8192), /Invalid FFT/);
    assert.throws(() => raw(255), /Invalid FFT/);
    assert.throws(() => raw(64, NaN), /Invalid FFT/);
    store.markGap("p");
    store.append("p", signal(32, 2, 4200), 4231 * 5);
    assert.deepStrictEqual(raw(64), { available: 32, gap: true });
    store.append("p", [{ name: "gyro", t: 4232 * 5, value: null }], 4232 * 5);
    assert.deepStrictEqual(raw(64), { available: 0, gap: true });
    store.configure("p", [{ ...channel, type: "u64", historyFromMs: 4240 * 5 }]);
    const samples = signal(80, 4, 4233).map((p, i) => ({
        ...p,
        value: 2 ** 60,
        valueText: String(2n ** 60n + BigInt(i))
    }));
    store.append("p", samples, samples.at(-1).t);
    assert.strictEqual(raw(64, 4250 * 5).available, 11);
    assert.strictEqual(raw(64).data[1], -63);
});

scenario("only visible scalars are requested, requests stop while hidden and frozen views keep their spectrum", () => {
    const page = render(getLiveWatchContent({}, "en"));
    try {
        const host = chartHistoryHost(page);
        const el = (id) => page.document.getElementById(id);
        Object.defineProperties(el("fftCanvas"), { clientWidth: { value: 600 }, clientHeight: { value: 220 } });
        page.send({ type: "watchList", items: [channel, { ...channel, name: "speed", address: channel.address + 4 }] });
        host.samples(signal(256));
        host.draw(10);
        const requests = () => page.messages.filter((m) => m.type === "chartSpectrum");
        assert.strictEqual(requests().length, 0);
        el("fft").click();
        host.draw(20);
        assert.match(el("fftPeak").textContent, /12.5 Hz · 2$/);
        assert.strictEqual(requests().length, 1);
        el("fftScale").value = "db";
        el("fftScale").dispatchEvent(new page.window.Event("change"));
        assert.match(el("fftPeak").textContent, /6.0206 dB/);
        el("freeze").click();
        host.pump();
        host.samples(signal(256, 24, 256));
        host.draw(400);
        assert.ok(requests().at(-1).snapshotId);
        assert.match(el("fftPeak").textContent, /12.5 Hz/);
        el("freeze").click();
        host.draw(800);
        assert.match(el("fftPeak").textContent, /18.75 Hz/);
        el("fftSource").value = "speed";
        el("fftSource").dispatchEvent(new page.window.Event("change"));
        host.draw(900);
        assert.strictEqual(el("fftPeak").textContent, "");
        assert.match(el("fftEmpty").textContent, /0\/256/);
        el("fft").click();
        const before = requests().length;
        host.samples(signal(64, 8, 512));
        host.draw(1400);
        assert.strictEqual(requests().length, before);
        page.assertHealthy();
    } finally {
        page.close();
    }
});

scenario("a reply from a cleared history cannot replace the next spectrum", () => {
    const page = render(getLiveWatchContent({}, "en"));
    try {
        const host = chartHistoryHost(page);
        page.send({ type: "watchList", items: [channel] });
        host.samples(signal(256));
        page.document.getElementById("fft").click();
        page.window.draw(100);
        const request = page.messages.find((m) => m.type === "chartSpectrum");
        assert.ok(request);
        page.window.clearHistory();
        host.pump();
        host.samples(signal(256, 8));
        host.draw(500);
        const peak = page.document.getElementById("fftPeak");
        assert.match(peak.textContent, /6.25 Hz/);
        page.send({ ...request, type: "chartSpectrumResult", gap: true });
        assert.match(peak.textContent, /6.25 Hz/);
        page.send({ type: "curveVisibility", hidden: { gyro: true } });
        host.draw(1000);
        assert.strictEqual(peak.textContent, "");
        assert.match(page.document.getElementById("fftEmpty").textContent, /numeric curve/);
    } finally {
        page.close();
    }
});

scenario("panel route and worker isolate watched channels, revisions and snapshots", async () => {
    const history = new ChartHistoryService();
    const replies = [];
    const entry = { historyItems: [channel], historyRevision: 1, post: (m) => replies.push(m) };
    const handle = createLivePanelHandler(
        {
            _chartHistory: history,
            _debugSamplingScope: () => "p",
            _historyFeed: { flushAppend() {} }
        },
        entry,
        {}
    );
    try {
        await history.request("configure", ["p", [channel]]);
        await history.request("append", ["p", signal(256), 1275]);
        const request = { type: "chartSpectrum", requestId: 2, historyRevision: 1, name: "gyro", size: 256 };
        await handle({ ...request, historyRevision: 0 });
        assert.strictEqual(replies.length, 0);
        await handle({ ...request, name: "other" });
        assert.strictEqual(replies.pop().available, 0);
        await handle(request);
        const result = replies.pop();
        assert.strictEqual(result.type, "chartSpectrumResult");
        assert.strictEqual(analyze(result.data).peak, 16);
        const { snapshotId } = await history.request("freeze", ["p"]);
        await assert.rejects(history.request("spectrumSamples", ["other", "gyro", 64, null, snapshotId]), /snapshot/i);
    } finally {
        await history.dispose();
    }
}).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
