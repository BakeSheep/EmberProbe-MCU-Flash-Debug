"use strict";
// The waveform page: controls, painting and inspection, number bases, viewport arithmetic, and the viewport
// requests it sends for host-held history.
const assert = require("assert");
const { JSDOM } = require("jsdom");
const { create } = require("../src/webview/liveWatch/chartControls");
const { paint } = require("../src/webview/liveWatch/chart");
const I = require("../src/webview/liveWatch/chartInspection");
const { envelopeIndices, jitterBands } = require("../src/webview/liveWatch/chartInspection");
const VP = require("../src/webview/liveWatch/viewport");
const Styles = require("../src/webview/liveWatch/seriesStyles");
const A = require("../src/webview/liveWatch/analysisState");
const { SeriesStyleStore } = require("../src/services/seriesStyleStore");
const { getLiveWatchContent } = require("../src/liveWatchView");
const { fmtExact } = require("../src/webview/valueTree");
const { ChartHistoryStore } = require("../src/services/chartHistoryStore");
const { encodeViewport } = require("../src/webview/liveWatch/chartTransport");
const { render } = require("./helpers/render-webview");
const { chartHistoryHost } = require("./helpers/chart-history-host");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");

// Toolbar controls, accessibility and overlap
async function controls() {
    const dom = new JSDOM(
        '<div id="chartOverview"><div id="chartTimeline"></div></div><button id="freeze"></button><div class="side-head"></div><div class="chart-head"></div><section><div><div id="chartStage"><canvas id="chart"></canvas><div id="chartEmpty"></div></div></div></section><span id="points"></span><span id="range"></span>'
    );
    try {
        const doc = dom.window.document,
            actions = [];
        const series = ["a", "b"].map((name) => ({
            item: { name },
            arr: [
                { t: 0, v: 1.5 },
                { t: 100, v: 2.7 }
            ]
        }));
        const state = {
            chart: {
                x: { min: 0, max: 100 },
                pointer: { x: 100, y: 100 },
                geometry: { padL: 10, pw: 300 },
                hits: [{ name: "a", point: series[0].arr[0] }]
            },
            analysis: {},
            hidden: {},
            watch: [{ name: "a", type: "u32" }],
            types: ["u32", "f32"],
            style: () => ({ color: "#1684c5", line: "solid" }),
            compare: true,
            frozen: false,
            lang: "en"
        };
        let tooltipName = "";
        const controls = create({
            document: doc,
            t: (k) => k,
            change: (...args) => actions.push(args),
            get: () => state,
            fmtNum: String,
            tooltipName: (name) => tooltipName || name,
            time: String,
            inspection: I
        });
        const row = doc.createElement("div"),
            swatch = doc.createElement("button");
        row.append(swatch);
        doc.body.append(row);
        controls.decorate(row, "a", swatch);
        controls.refresh(series);
        assert.equal(doc.getElementById("curveTooltip").textContent, "a: 1.5");
        tooltipName = ".value_";
        controls.refresh(series);
        assert.equal(
            doc.getElementById("curveTooltip").textContent,
            ".value_: 1.5",
            "metadata updates refresh unchanged hits"
        );
        tooltipName = "";
        controls.refresh(series);
        assert.ok(row.classList.contains("curve-emphasis"));
        state.chart.pointer = null;
        controls.refresh(series);
        assert.ok(!row.classList.contains("curve-emphasis"), "cached plot hits require an active plot pointer");
        state.chart.hoverName = "a";
        controls.refresh(series);
        assert.ok(row.classList.contains("curve-emphasis"), "card hover still highlights its series");
        state.chart.hoverName = null;
        row.dispatchEvent(new dom.window.Event("pointerenter"));
        row.dispatchEvent(new dom.window.Event("pointerleave"));
        row.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true }));
        assert.equal(row.querySelector(".series-options"), null);
        const type = doc.querySelector(".series-type");
        type.value = "f32";
        type.dispatchEvent(new dom.window.Event("change"));
        assert.deepEqual(actions.at(-1), ["type", { name: "a", type: "f32" }]);
        const color = doc.querySelector('input[type="color"]');
        color.value = "#aabbcc";
        color.dispatchEvent(new dom.window.Event("input"));
        assert.equal(actions.at(-1)[1].style.color, "#aabbcc");
        const lineButtons = [...doc.querySelectorAll(".series-line button")];
        assert.deepEqual(
            lineButtons.map((b) => b.dataset.line),
            ["solid", "dashed", "dotted"]
        );
        assert.equal(lineButtons[0].getAttribute("aria-pressed"), "true");
        for (const selected of [lineButtons[1], lineButtons[0], lineButtons[2]]) {
            selected.click();
            assert.deepEqual(actions.at(-1), [
                "style",
                { name: "a", field: "line", style: { color: "#aabbcc", line: selected.dataset.line } }
            ]);
            for (const option of lineButtons)
                assert.equal(option.getAttribute("aria-pressed"), String(option === selected));
        }
        color.value = "#112233";
        color.dispatchEvent(new dom.window.Event("input"));
        assert.equal(actions.at(-1)[1].style.line, "dotted", "changing color preserves the selected line button");
        doc.getElementById("seriesOnly").click();
        assert.deepEqual(actions.at(-1), ["focus", "a"]);
        row.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true }));
        doc.getElementById("seriesRemove").click();
        assert.deepEqual(actions.at(-1), ["remove", "a"]);
        row.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true }));
        assert.equal(doc.getElementById("seriesClose"), null);
        doc.querySelector('[data-radix="16"]').click();
        assert.deepEqual(actions.at(-1), ["radix", { name: "a", radix: 16 }]);
        assert.equal(doc.querySelector('[data-radix="16"]').getAttribute("aria-pressed"), "true");
        assert.equal(doc.querySelector('[data-radix="10"]').getAttribute("aria-pressed"), "false");
        doc.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape" }));
        assert.ok(doc.querySelector(".series-menu").classList.contains("hidden"));
        assert.equal(doc.activeElement, row);
        row.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true }));
        assert.ok(!doc.querySelector(".series-menu").classList.contains("hidden"));
        doc.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape" }));
        row.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true }));
        doc.body.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
        assert.ok(doc.querySelector(".series-menu").classList.contains("hidden"));
        state.watch.push({ name: "object", isComposite: true });
        const compositeRow = doc.createElement("div");
        doc.body.append(compositeRow);
        controls.decorate(compositeRow, "object");
        compositeRow.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true }));
        assert.equal(doc.querySelector(".series-radix"), null);
        assert.ok(doc.getElementById("seriesOnly").hidden);
        assert.equal(doc.activeElement, doc.getElementById("seriesRemove"));
        doc.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape" }));
        doc.getElementById("importSidebar").click();
        assert.deepEqual(actions.at(-1), ["importSidebar"]);
        for (const id of ["showAll", "hideAll", "restoreCurves"]) doc.getElementById(id).click();
        state.frozen = true;
        state.archiveBudget = { usedBytes: 12.3 * 1024 * 1024, maxBytes: 4 * 1024 * 1024 * 1024 };
        state.chart.hits = [{ name: "b", point: series[0].arr[1] }];
        controls.refresh(series);
        assert.equal(doc.getElementById("curveTooltip").textContent, "b: 2.7");
        assert.equal(doc.getElementById("chartViewStatus").textContent, "lw.viewFrozen · 12.3 MiB / 4 GiB");
        assert.equal(doc.getElementById("chartViewStatus").title, "lw.archiveUsageTitle");
        state.frozen = false;
        state.archiveBudget = { usedBytes: 0, maxBytes: 4 * 1024 * 1024 * 1024 };
        controls.refresh(series);
        assert.equal(doc.getElementById("chartViewStatus").textContent, "0 B / 4 GiB");
        state.archiveBudget = { usedBytes: 1.5 * 1024 * 1024 * 1024, maxBytes: 4 * 1024 * 1024 * 1024 };
        controls.refresh(series);
        assert.equal(doc.getElementById("chartViewStatus").textContent, "1.50 GiB / 4 GiB");
        state.frozen = true;
        state.hidden.a = true;
        const hiddenRow = doc.createElement("div"),
            hiddenSwatch = doc.createElement("button");
        hiddenRow.append(hiddenSwatch);
        controls.decorate(hiddenRow, "a", hiddenSwatch);
        assert.equal(hiddenSwatch.getAttribute("aria-pressed"), "false");
        assert.equal(hiddenSwatch.textContent, "");
        assert.equal(hiddenSwatch.style.background, "rgb(128, 128, 128)");
        state.analysis = {};
        state.chart.hits = [];
        state.chart.pointer = null;
        state.compare = false;
        controls.refresh(series);
        assert.ok(doc.getElementById("curveTooltip").classList.contains("hidden"));
        const tooltipEl = doc.getElementById("curveTooltip");
        const stageEl = doc.getElementById("chartStage");
        let layoutReads = 0;
        for (const [el, prop] of [
            [tooltipEl, "offsetWidth"],
            [tooltipEl, "offsetHeight"],
            [stageEl, "clientWidth"],
            [stageEl, "clientHeight"]
        ])
            Object.defineProperty(el, prop, {
                configurable: true,
                get: () => ++layoutReads
            });
        controls.refresh(series);
        assert.equal(layoutReads, 0, "hidden tooltip skips layout reads on refresh");
        for (const [el, prop] of [
            [tooltipEl, "offsetWidth"],
            [tooltipEl, "offsetHeight"],
            [stageEl, "clientWidth"],
            [stageEl, "clientHeight"]
        ])
            delete el[prop];

        const calls = [];
        const ctx = new Proxy(
            {},
            {
                get: (target, key) =>
                    target[key] ||
                    (key === "measureText" ? () => ({ width: 50 }) : (...args) => calls.push([key, ...args])),
                set: (target, key, value) => {
                    target[key] = value;
                    return true;
                }
            }
        );
        const canvas = { clientWidth: 600, clientHeight: 300, width: 0, height: 0 };
        const chartState = {
            x: { min: 0, max: 100 },
            y: { min: 0, max: 4 },
            autoY: false,
            endNames: true,
            cursors: { A: 0, B: 100 },
            pointer: { x: 100, y: 100 }
        };
        const options = {
            canvas,
            ctx,
            chartState,
            series,
            norm: false,
            hasBounds: true,
            pixelRatio: 2,
            style: { fontFamily: "sans-serif", getPropertyValue: () => "" },
            elements: Object.fromEntries(["chartEmpty", "points", "range"].map((id) => [id, doc.getElementById(id)])),
            VP,
            padRange: (a, b) => ({ min: a - 1, max: b + 1 }),
            fmtNum: String,
            colorFor: () => "red",
            styleFor: () => ({ color: "#abcdef", line: "dashed" }),
            inspection: I,
            formatChartTime: String,
            t: String
        };
        paint(options);
        const geometry = chartState.curveGeometry;
        chartState.pointer = I.pointAt(geometry.value[0], 0);
        paint(options);
        assert.equal(chartState.curveGeometry, geometry, "pointer movement reuses geometry");
        assert.deepEqual(
            chartState.hits.map((h) => h.name),
            ["a", "b"]
        );
        assert.ok(!calls.some(([op, text]) => op === "fillText" && text === "a"));
        chartState.cursors = { A: -1, B: 200 };
        paint({ ...options, norm: true });
        paint(options);
        assert.equal(chartState.autoY, false);
        console.log("Chart controls, accessibility and overlap tests passed");
    } finally {
        dom.window.close();
    }
}

async function activeStyles() {
    await scenario(
        "Legacy assignments survive migration until individually reset, including hidden variables",
        async () => {
            const legacy = {
                version: 1,
                styles: { v13: { color: "#3dc229", line: "dashed" }, v25: { color: "#29c24a", line: "dotted" } }
            };
            const data = new Map([["emberprobe.seriesStyles.v1", legacy]]);
            const state = { get: (key) => data.get(key), update: async (key, value) => data.set(key, value) };
            const store = new SeriesStyleStore(state);
            const page = render(getLiveWatchContent({}, "en"));
            try {
                const sync = () => page.send({ type: "seriesStyles", styles: store.styles });
                sync();
                page.send({
                    type: "watchList",
                    items: ["v13", "v25"].map((name, i) => ({
                        name,
                        type: "u32",
                        size: 4,
                        address: 0x20000000 + 4 * i
                    }))
                });
                const w = page.window;
                assert.equal(w.styleFor("v13").line, "dashed");
                page.document
                    .querySelector(".var-card")
                    .dispatchEvent(new w.MouseEvent("contextmenu", { bubbles: true }));
                page.document.getElementById("resetSeriesStyle").click();
                const message = page.messages.at(-1);
                assert.equal(message.type, "resetSeriesStyle");
                assert.equal(message.name, "v13");
                w.toggleCurve("v13");
                await store.reset([message.name]);
                sync();
                w.toggleCurve("v13");
                assert.equal(w.styleFor("v13").line, "solid");
                assert.deepEqual({ ...w.styleFor("v25") }, legacy.styles.v25);
                assert.equal(new SeriesStyleStore(state).styles.v13, undefined);
                assert.equal(legacy.styles.v13.line, "dashed");
                page.assertHealthy();
            } finally {
                page.close();
            }
        }
    );
    await scenario("Only the edited field persists and failed writes cannot hitchhike on later saves", async () => {
        let saved;
        let fail = true;
        const state = {
            get: () => saved,
            update: async (_key, value) => {
                if (fail) {
                    fail = false;
                    throw new Error("disk full");
                }
                saved = structuredClone(value);
            }
        };
        const store = new SeriesStyleStore(state);
        const auto = Styles.active(
            {},
            Array.from({ length: 49 }, (_, i) => "v" + i)
        ).v48;
        assert.equal(auto.line, "dashed");
        const edit = { ...auto, color: "#abcdef" };
        const bad = store.update("failed", edit);
        const good = store.update("v48", edit, "color");
        await assert.rejects(bad, /disk full/);
        await good;
        await store.update("manualLine", edit, "line");
        const restored = new SeriesStyleStore(state).styles;
        assert.deepEqual({ ...restored }, { v48: { color: "#abcdef" }, manualLine: { line: "dashed" } });
        assert.deepEqual(Styles.active(restored, ["v48"]).v48, { color: "#abcdef", line: "solid" });
        assert.deepEqual(Styles.active(restored, ["manualLine"]).manualLine, auto);
        assert.equal(saved.version, 2);
        fail = true;
        await assert.rejects(store.reset(["v48"]), /disk full/);
        assert.deepEqual(store.styles.v48, { color: "#abcdef" });
    });
    await scenario("Reclaiming a selected old style frees capacity without erasing concurrent edits", async () => {
        let saved = {
            version: 1,
            styles: Object.fromEntries(Array.from({ length: 4096 }, (_, i) => ["v" + i, Styles.preview]))
        };
        const store = new SeriesStyleStore({
            get: () => saved,
            update: async (_key, v) => {
                saved = v;
            }
        });
        await assert.rejects(store.update("new", Styles.preview), /limit/);
        const snapshot = store.styles;
        await store.update("v2", { color: "#abcdef", line: "dashed" });
        await store.reset(["v1", "v2"], snapshot);
        await store.update("new", Styles.preview);
        assert.equal(store.styles.v1, undefined);
        assert.equal(store.styles.v2.line, "dashed");
        assert.equal(Object.keys(store.styles).length, 4096);
    });
    const record = Object.create(null);
    assert.equal(Styles.palette.length, 48);
    for (let i = 0; i < 180; i++) {
        const style = Styles.ensure(record, "curve" + i);
        assert.ok(Styles.valid(style));
        if (i < 144) assert.equal(style.line, Styles.lines[Math.floor(i / 48)]);
    }
    assert.equal(new Set(Object.values(record).map((s) => s.color + s.line)).size, 180);
    const hiddenStyles = Styles.active({}, [], record, Object.keys(record));
    assert.equal(hiddenStyles.curve48, record.curve48, "hiding retains dashed styles");
    assert.equal(hiddenStyles.curve96, record.curve96, "hiding retains dotted styles");
    assert.equal(
        new Set(
            Object.values(record)
                .slice(0, 48)
                .map((s) => s.color)
        ).size,
        48
    );
    const overrides = { hidden: { color: Styles.palette[0], line: "dotted" } };
    let active = Styles.active(overrides, ["a", "b"]);
    assert.equal(active.a.color, Styles.palette[0], "inactive overrides do not consume colors");
    const b = active.b;
    const a = active.a;
    active = Styles.active(overrides, ["b", "c"], active, ["a", "b", "c"]);
    assert.equal(active.b, b, "curves that remain enabled keep their appearance");
    assert.equal(active.a, a, "a previously enabled hidden curve retains its slot");
    assert.equal(active.c.color, Styles.palette[2], "new curves skip hidden reservations");
    active = Styles.active(overrides, ["b", "c"], active);
    assert.ok(!Object.hasOwn(active, "a"), "removing a variable releases its reservation");
    overrides.c = b;
    active = Styles.active(overrides, ["b", "c"], active);
    assert.equal(active.c, b, "explicit styles take priority");
    assert.notEqual(active.b.color + active.b.line, b.color + b.line);

    const hidden = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ["hidden" + i, true]));
    const page = render(getLiveWatchContent({}, "en"), { hidden });
    const other = render(getLiveWatchContent({}, "en"));
    try {
        const w = page.window;
        const current = () => w.eval("state.curveStyles");
        w.addSymbol({
            name: "large",
            address: 0x20000000,
            size: 400,
            isComposite: true,
            compositeLayout: {
                kind: "struct",
                byteSize: 400,
                members: Array.from({ length: 100 }, (_, i) => ({
                    name: "m" + i,
                    offset: i * 4,
                    watchType: "u32",
                    byteSize: 4
                }))
            }
        });
        assert.equal(Object.keys(current()).length, 0, "structure members are inspection-only until enabled");
        page.document
            .querySelector(".var-card.composite")
            .dispatchEvent(new w.MouseEvent("contextmenu", { bubbles: true }));
        assert.equal(Object.keys(current()).length, 0, "composite menus do not allocate styles");
        page.send({
            type: "watchList",
            items: Array.from({ length: 100 }, (_, i) => ({
                name: "hidden" + i,
                address: 0x20001000 + i * 4,
                type: "u32",
                size: 4
            }))
        });
        assert.equal(Object.keys(current()).length, 0, "hidden watches do not allocate styles");
        page.document.querySelector(".var-card").dispatchEvent(new w.MouseEvent("contextmenu", { bubbles: true }));
        assert.equal(Object.keys(current()).length, 0, "hidden scalar menus only preview a style");
        w.toggleCurve("hidden99");
        const first = { ...w.styleFor("hidden99") };
        assert.deepEqual(first, { color: Styles.palette[0], line: "solid" });
        w.toggleCurve("hidden98");
        const second = w.styleFor("hidden98");
        w.toggleCurve("hidden99");
        w.toggleCurve("hidden97");
        assert.equal(w.styleFor("hidden98"), second);
        assert.deepEqual({ ...w.styleFor("hidden99") }, first, "hidden curves retain their styles");
        const third = { ...w.styleFor("hidden97") };
        assert.notEqual(third.color, first.color, "new curves do not reuse a hidden curve's color");
        w.toggleCurve("hidden99");
        assert.deepEqual({ ...w.styleFor("hidden99") }, first, "reenabling restores the original style");
        w.toggleCurve("hidden99");
        w.removeVar("hidden97");
        w.toggleCurve("hidden96");
        assert.deepEqual({ ...w.styleFor("hidden96") }, third, "removal releases the automatic slot");
        assert.equal(page.messages.filter((m) => m.type === "setSeriesStyle").length, 0);
        other.send({ type: "watchList", items: [{ name: "other", address: 0x20000000, type: "u32", size: 4 }] });
        assert.deepEqual({ ...other.window.styleFor("other") }, first, "panels allocate independently");
        const custom = { color: "#123456", line: "dotted" };
        w.chartAction("style", { name: "hidden98", style: custom });
        assert.equal(page.messages.at(-1).type, "setSeriesStyle");
        page.send({ type: "seriesStyles", styles: { hidden98: custom, unused: custom } });
        w.toggleCurve("hidden98");
        w.toggleCurve("hidden98");
        assert.deepEqual({ ...w.styleFor("hidden98") }, custom, "saved manual styles survive hide and restore");
        w.chartAction("focus", "hidden95");
        assert.equal(Object.keys(current()).length, 4, "focus retains the other curves' style reservations");
        assert.deepEqual({ ...w.styleFor("hidden99") }, first);
        w.chartAction("restore");
        assert.ok(current().hidden98 && current().hidden96);
        const reserved = JSON.stringify(current());
        w.chartAction("hideAll");
        assert.equal(JSON.stringify(current()), reserved, "hide all keeps every allocated style");
        w.chartAction("showAll");
        assert.equal(Object.keys(current()).length, 99);
        assert.equal(new Set(Object.values(current()).map((s) => s.color + s.line)).size, 99);
        page.assertHealthy();
        other.assertHealthy();
    } finally {
        page.close();
        other.close();
    }
}

// Curve identity, inspection, snapshots and interaction
async function experience() {
    const record = Object.create(null);
    for (let i = 0; i < 40; i++) assert.ok(Styles.valid(Styles.ensure(record, "v" + i)));
    assert.equal(new Set(Object.values(record).map((s) => s.color)).size, 40);
    const first = record.v0;
    assert.equal(Styles.ensure(record, "v0"), first);
    assert.equal(Styles.valid({ color: "red", line: "solid" }), false);
    assert.equal(Styles.validName("bad\nname"), false);
    assert.equal(Styles.validName(null), false);
    assert.deepEqual(Object.keys(Styles.clean({ a: { color: "bad", line: "solid" } })), []);
    assert.deepEqual(Styles.dash("dotted"), [2, 4]);
    assert.deepEqual(Styles.dash("dashed"), [8, 4]);
    assert.deepEqual(Styles.dash("solid"), []);
    let saved;
    const state = {
        get: () => saved,
        update: async (_key, value) => {
            saved = structuredClone(value);
        }
    };
    const store = new SeriesStyleStore(state);
    assert.equal(Object.keys(store.styles).length, 0, "watch lists do not reserve styles");
    await store.update("b", { color: "#abcdef", line: "dashed" });
    await Promise.all([
        store.update("new", { color: "#123456", line: "solid" }),
        store.update("new2", { color: "#654321", line: "dotted" })
    ]);
    assert.equal(new SeriesStyleStore(state).styles.b.color, "#abcdef");
    await assert.rejects(store.update("ignored"));
    await assert.rejects(store.update("", {}));
    await assert.rejects(store.update("bad", { color: "#000000", line: "bad" }));

    const series = [
        {
            item: { name: "x" },
            arr: [
                { t: 10, v: 1 },
                { t: 20, v: 2 }
            ]
        },
        { item: { name: "x" }, arr: [{ t: 40, v: 4 }] }
    ];
    const geometry = ["b", "a"].map((name) => ({
        name,
        points: [
            { x: 0, y: 0, raw: series[0].arr[0] },
            { x: 100, y: 100, raw: series[0].arr[1] }
        ]
    }));
    assert.deepEqual(
        I.hit(geometry, { x: 50, y: 50 }).map((h) => h.name),
        ["a", "b"]
    );
    assert.equal(I.hit(geometry, { x: 50, y: 80 }).length, 0);
    assert.deepEqual(I.hit(geometry, null), []);
    assert.equal(I.hit([{ name: "dot", points: [{ x: 0, y: 0, raw: { t: 0, v: 0 } }] }], { x: 3, y: 4 }).length, 1);

    const analysis = A.create();
    const hidden = A.focus(analysis, { z: true }, ["x", "y", "z"], "x");
    A.focus(analysis, hidden, ["x", "y", "z"], "y");
    assert.deepEqual(A.restore(analysis, ["x", "y", "z", "new"]), { x: false, y: false, z: true, new: false });

    const graph = render(getLiveWatchContent({}, "en"));
    try {
        const w = graph.window,
            doc = graph.document,
            host = chartHistoryHost(graph);
        Object.defineProperties(doc.getElementById("chart"), {
            clientWidth: { value: 700 },
            clientHeight: { value: 400 }
        });
        const scalar = (name) => ({ name, address: 0x20000000, size: 4, type: "u32" });
        graph.send({ type: "watchList", items: [scalar("a"), scalar("b"), scalar("c")] });
        host.samples([
            { name: "a", value: 1, t: 1000 },
            { name: "b", value: 2, t: 1000 }
        ]);
        host.samples([
            { name: "a", value: 3, t: 2000 },
            { name: "b", value: 4, t: 2000 }
        ]);
        host.draw(100);
        assert.equal(doc.querySelector(".top .bar"), null, "the redundant chart title row is removed");
        assert.equal(doc.getElementById("sideToggle").previousElementSibling, doc.getElementById("dot"));
        assert.equal(doc.getElementById("langToggle"), null, "the chart has no language toggle");
        const sideToggle = doc.getElementById("sideToggle");
        assert.equal(sideToggle.getAttribute("aria-expanded"), "true");
        sideToggle.click();
        assert.equal(sideToggle.getAttribute("aria-expanded"), "false");
        assert.ok(doc.getElementById("layout").classList.contains("side-collapsed"));
        assert.equal(sideToggle.getAttribute("aria-label"), sideToggle.title);
        sideToggle.click();
        assert.equal(sideToggle.getAttribute("aria-expanded"), "true");
        assert.equal(doc.querySelector(".chart-overview-head"), null);
        assert.equal(
            doc.getElementById("chartAxisStart").closest("#chartTimeline"),
            doc.getElementById("chartTimeline")
        );
        assert.equal(doc.getElementById("chartAxisStart").textContent, "00:00");
        assert.equal(doc.getElementById("chartAxisEnd").textContent, "00:01");
        for (const id of [
            "endNames",
            "compareValues",
            "measureCurves",
            "fitY",
            "chartUndo",
            "followLatest",
            "curveReadings",
            "cursorA",
            "cursorB"
        ])
            assert.equal(doc.getElementById(id), null, `removed control: ${id}`);
        assert.ok(doc.querySelector(".side-curve-tools #showAll"));
        assert.ok(doc.querySelector(".side-curve-tools #hideAll"));
        assert.equal(doc.getElementById("autoY"), null);
        const windowSelect = doc.getElementById("timeWindow");
        const windowControl = doc.getElementById("timeWindowControl");
        const windowTrigger = doc.getElementById("timeWindowTrigger");
        assert.equal(windowControl.nextElementSibling.id, "chartTimeline");
        assert.equal(windowSelect.hidden, true);
        assert.equal(windowSelect.selectedOptions[0].textContent, "30 s");
        assert.equal(windowTrigger.querySelector(".time-window-label").textContent, "30 s");
        assert.equal(windowTrigger.getAttribute("aria-label"), "Window");
        windowTrigger.click();
        const windowMenu = doc.getElementById("timeWindowMenu");
        assert.ok(windowMenu.classList.contains("chart-fit-menu") && !windowMenu.classList.contains("hidden"));
        assert.equal(
            windowMenu.querySelector('[data-value="custom"]').hidden,
            true,
            "custom option stays hidden until a custom zoom is active"
        );
        windowMenu.querySelector('[data-value="10"]').click();
        assert.equal(windowSelect.value, "10");
        assert.equal(windowTrigger.querySelector(".time-window-label").textContent, "10 s");
        assert.ok(windowMenu.classList.contains("hidden"));
        windowTrigger.click();
        doc.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape" }));
        assert.ok(windowMenu.classList.contains("hidden"));
        assert.equal(doc.activeElement, windowTrigger);
        windowMenu.querySelector('[data-value="30"]').click();
        assert.equal(doc.getElementById("chartFit").parentNode.previousElementSibling.id, "chartTimeline");
        assert.equal(doc.querySelector(".remove").textContent, "×");
        const hitPoint = w.Inspection.pointAt(w.chartState.curveGeometry.value[0], 0);
        w.chartState.hits = [];
        doc.getElementById("chart").dispatchEvent(
            new w.MouseEvent("click", { button: 0, clientX: hitPoint.x, clientY: hitPoint.y })
        );
        host.pump();
        assert.ok(w.eval("state").frozen, "click identifies its own position without waiting for a hover frame");
        w.chartState.pointer = { x: hitPoint.x, y: hitPoint.y };
        host.draw(150);
        assert.equal(doc.getElementById("curveTooltip").textContent, "a: 1");
        const nextPoint = w.Inspection.pointAt(
            w.chartState.curveGeometry.value[0],
            w.chartState.curveGeometry.value[0].raw.length - 1
        );
        w.chartState.pointer = { x: nextPoint.x, y: nextPoint.y };
        host.draw(250);
        assert.equal(doc.getElementById("curveTooltip").textContent, "a: 3", "frozen hover updates at new position");
        const otherPoint = w.Inspection.pointAt(
            w.chartState.curveGeometry.value[1],
            w.chartState.curveGeometry.value[1].raw.length - 1
        );
        w.chartState.pointer = { x: otherPoint.x, y: otherPoint.y };
        host.draw(350);
        assert.equal(doc.getElementById("curveTooltip").textContent, "b: 4", "frozen hover can inspect another series");
        w.resumeChart();
        host.pump();
        const card = doc.querySelector('[data-series-name="b"]');
        w.chartState.pointer = { x: otherPoint.x, y: otherPoint.y };
        w.chartState.hits = [{ name: "b", point: { t: 2000, v: 4 } }];
        card.dispatchEvent(new w.Event("pointerenter"));
        assert.equal(w.chartState.pointer, null, "card hover discards the previous plot pointer");
        assert.equal(w.chartState.hits.length, 0);
        w.draw(360);
        assert.ok(card.classList.contains("curve-emphasis"));
        card.dispatchEvent(new w.Event("pointerleave"));
        w.draw(370);
        assert.equal(doc.querySelector(".curve-emphasis"), null);
        host.samples([{ name: "b", value: 5, t: 2100 }]);
        host.draw(470);
        assert.equal(doc.querySelector(".curve-emphasis"), null, "new samples cannot restore stale card hover");
        const oldColor = w.colorFor("b"),
            count = graph.messages.length;
        doc.querySelector(".swatch").click();
        assert.equal(graph.messages.length, count, "hiding never alters sampling subscription");
        assert.equal(doc.querySelector(".curve-toggle").getAttribute("aria-pressed"), "false");
        doc.querySelector(".var-name").click();
        assert.equal(w.eval("state").hidden.a, false, "clicking the scalar name restores the curve");
        assert.equal(doc.querySelector(".curve-toggle").getAttribute("aria-pressed"), "true");
        const copyCount = graph.messages.length;
        doc.querySelector(".var-value").click();
        assert.equal(graph.messages.length, copyCount + 1);
        assert.equal(graph.messages.at(-1).type, "copyText");
        assert.equal(w.eval("state").hidden.a, false, "copying a value must not toggle its curve");
        w.chartState.autoY = false;
        w.chartState.y = { min: -10, max: 10 };
        w.toggleCurve("b");
        w.draw(200);
        assert.equal(w.chartState.autoY, false);
        assert.equal(w.chartState.y.min, -10);
        w.chartAction("focus", "a");
        w.chartAction("focus", "c");
        w.chartAction("restore");
        assert.equal(w.eval("state").hidden.b, true);
        assert.equal(w.eval("state").hidden.a, false);
        w.chartAction("showAll");
        w.chartAction("hideAll");
        assert.ok(w.eval("state").watch.every((item) => w.eval("state").hidden[item.name]));
        w.chartAction("showAll");
        doc.body.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Alt", bubbles: true }));
        assert.equal(w.eval("state").frozen, false, "Alt no longer freezes the chart");
        w.freezeChart();
        host.pump();
        for (let i = 0; i < 105; i++) host.samples([{ name: "a", value: i, t: 3000 + i }]);
        assert.equal(w.eval("state").latest.a, 104);
        host.draw(480);
        assert.equal(
            w
                .chartData()
                .find((s) => s.item.name === "a")
                .arr.at(-1).v,
            3,
            "a frozen chart keeps drawing its snapshot"
        );
        w.eval("exportDialog").open();
        assert.equal(doc.getElementById("exportSource"), null);
        assert.equal(graph.messages.at(-1).type, "samplingArchiveInfo", "frozen charts export full history");
        graph.send({
            type: "samplingArchiveInfo",
            openExport: true,
            historyRevision: 0,
            variables: ["a"],
            firstTimestampMs: 1000,
            lastTimestampMs: 3104
        });
        w.eval("exportDialog").apply();
        assert.equal(graph.messages.at(-1).type, "exportCsv");
        w.removeVar("a");
        assert.equal(w.colorFor("b"), oldColor);
        w.resumeChart();
        host.pump();
        assert.equal(w.eval("state").frozen, false);
        w.draw(500);
        assert.equal(w.chartState.autoY, false);
        w.clearHistory();
        host.pump();
        host.samples([{ name: "b", value: 1, t: 1000 }]);
        w.clearHistory();
        host.pump();
        host.draw(600);
        assert.ok(doc.getElementById("chartEmpty").textContent.includes("Waiting"));
        graph.send({ type: "watchList", items: [] });
        w.draw(700);
        const symbol = {
            name: "sensor",
            address: 0x20000000,
            size: 4,
            isComposite: true,
            compositeLayout: {
                kind: "struct",
                byteSize: 4,
                members: [{ name: "x", offset: 0, watchType: "u32", byteSize: 4 }]
            }
        };
        w.addSymbol(symbol);
        assert.equal(doc.querySelector(".comp-body .comp-note"), null, "omit the member plotting hint");
        doc.querySelector(".member-name").click();
        host.samples([{ name: "sensor.x", value: 8, t: 1000 }]);
        const before = graph.messages.length;
        doc.querySelector(".member-name").click();
        assert.equal(w.eval("state").hidden["sensor.x"], true);
        assert.equal(graph.messages.length, before);
        assert.ok(w.eval("state").watch.some((v) => v.name === "sensor.x"));
        doc.querySelector(".member-swatch").click();
        doc.querySelector(".member-row[data-series-name]").dispatchEvent(
            new w.MouseEvent("contextmenu", { bubbles: true })
        );
        doc.getElementById("seriesOnly").click();
        assert.equal(w.analysis.focused, "sensor.x");
        w.removeVar("sensor.x");
        assert.equal(w.analysis.focused, null);
        w.addSymbol({
            name: "outer",
            address: 0x20000004,
            size: 4,
            isComposite: true,
            compositeLayout: {
                kind: "struct",
                members: [
                    {
                        name: "inner",
                        offset: 0,
                        compositeLayout: {
                            kind: "struct",
                            members: [{ name: "x", offset: 0, watchType: "u32", byteSize: 4 }]
                        }
                    }
                ]
            }
        });
        doc.querySelector(".comp-nest .comp-head").click();
        assert.ok(doc.querySelector(".comp-nest .comp-members").classList.contains("open"));
        doc.querySelector(".comp-nest .member-name").click();
        assert.ok(doc.querySelector(".comp-nest .comp-members").classList.contains("open"));
        assert.ok(w.eval("state").watch.some((item) => item.name === "outer.inner.x"));
        graph.assertHealthy();
    } finally {
        graph.close();
    }
    const timeline = render(getLiveWatchContent({}, "en"));
    try {
        const w = timeline.window;
        const host = chartHistoryHost(timeline);
        const doc = timeline.document;
        const from = doc.getElementById("chartFromRange");
        const to = doc.getElementById("chartToRange");
        Object.defineProperty(doc.getElementById("chartTimeline"), "clientWidth", { value: 500 });
        timeline.send({ type: "watchList", items: [{ name: "tick", address: 0x20000000, type: "u32", size: 4 }] });
        const origin = 1000000;
        const sample = (time) => host.samples([{ name: "tick", value: time, t: origin + time }]);
        const sync = () => {
            w.syncTimeBounds();
            w.refreshChartTimeline();
        };
        // jsdom does not dispatch pointer events to onpointer* properties like Chromium does.
        const pointer = (element, type) => element["on" + type]({ button: 0, currentTarget: element });
        const input = (element, value) => {
            element.value = String(value);
            element.dispatchEvent(new w.Event("input"));
        };
        sample(0);
        sample(70000);
        sync();
        assert.equal(w.chartState.follow, true);
        pointer(from, "pointerdown");
        sample(71000);
        sync();
        assert.equal(w.chartState.x.min - origin, 40000, "the preset must not move the left edge during its drag");
        assert.equal(w.chartState.x.max - origin, 71000);
        input(from, 20000);
        sample(72000);
        sync();
        assert.equal(w.chartState.x.min - origin, 20000);
        assert.equal(w.chartState.x.max - origin, 72000, "resizing the left edge preserves right-edge attachment");
        assert.equal(w.chartState.follow, true);
        sample(73000);
        pointer(from, "pointercancel");
        assert.equal(w.chartState.endpointDrag, null);
        assert.equal(w.chartState.x.max - origin, 73000, "release includes samples not drawn yet");
        sample(74000);
        sync();
        assert.equal(w.chartState.x.min - origin, 21000, "normal following preserves the resized width after release");
        assert.equal(w.chartState.x.max - origin, 74000);
        pointer(to, "pointerdown");
        input(to, 60000);
        assert.equal(w.chartState.follow, false, "moving the right edge away detaches it");
        sample(75000);
        sync();
        assert.equal(w.chartState.x.max - origin, 60000, "historical ranges must not start following on their own");
        input(to, 74500);
        assert.equal(w.chartState.x.max - origin, 75000, "the right edge snaps within tolerance");
        sample(76000);
        pointer(to, "lostpointercapture");
        assert.equal(w.chartState.endpointDrag, null);
        assert.equal(w.chartState.follow, true);
        assert.equal(
            w.chartState.x.min - origin,
            21000,
            "re-attaching the right edge keeps the left edge fixed during resizing"
        );
        assert.equal(w.chartState.x.max - origin, 76000);
        sync();
        input(from, 80000);
        assert.equal(w.chartState.x.max - w.chartState.x.min, 1, "endpoints cannot cross");
        input(from, 0);
        assert.equal(w.chartState.startPinned, true);
        sample(77000);
        sync();
        assert.equal(w.chartState.x.min - origin, 0);
        assert.equal(w.chartState.x.max - origin, 77000, "both attached edges retain the full range");
        assert.equal(doc.getElementById("chartAxisEnd").textContent, "01:17");
        timeline.assertHealthy();
    } finally {
        timeline.close();
    }
    console.log("Chart identity, inspection, snapshot and interaction tests passed");
}

// Jitter bands and envelopes
async function jitter() {
    function columns(values) {
        const xs = [],
            ys = [],
            raw = [];
        values.forEach((column, x) =>
            column.forEach((y, i) => {
                xs.push(x + (i + 0.5) / column.length);
                ys.push(y);
                raw.push({ t: xs.length, v: y === null ? null : -y });
            })
        );
        return { xs, ys, raw };
    }

    // Three reversing columns form one band; the line crosses each once on the smoothed midpoint.
    {
        const { xs, ys, raw } = columns([
            [0, 10, -10, 0],
            [0, 12, -8, 2],
            [1, 9, -9, 0],
            [0, 1]
        ]);
        const banded = jitterBands(xs, ys, raw);
        assert.equal(banded.bands.length, 1);
        assert.deepStrictEqual([...banded.bands[0].xs], [0.5, 1.5, 2.5]);
        assert.deepStrictEqual([...banded.bands[0].top], [-10, -8, -9]);
        assert.deepStrictEqual([...banded.bands[0].bottom], [10, 12, 9]);
        assert.deepStrictEqual([...banded.ys], [2 / 3, 2 / 3, 2 / 3, 0, 1], "midpoints are smoothed along the band");
        assert.deepStrictEqual([...jitterBands(xs, ys, raw, 3, 0).ys], [0, 2, 0, 0, 1]);
        assert.deepStrictEqual([...banded.xs].slice(0, 3), [0.5, 1.5, 2.5]);
    }

    // Jitter that only reverses across column edges is still banded.
    {
        const { xs, ys, raw } = columns([
            [-10, 10],
            [-10, 10],
            [-10, 10],
            [-10, 10]
        ]);
        const banded = jitterBands(xs, ys, raw);
        assert.equal(banded.bands.length, 1);
        assert.equal(banded.bands[0].xs.length, 4);
        assert.deepStrictEqual([...banded.ys], [0, 0, 0, 0]);

        // A calm column inside the noise joins the band instead of splitting it.
        const bridged = columns([
            [-10, 10],
            [-10, 10],
            [0, 0.5],
            [-10, 10],
            [-10, 10]
        ]);
        const joined = jitterBands(bridged.xs, bridged.ys, bridged.raw);
        assert.equal(joined.bands.length, 1);
        assert.equal(joined.bands[0].xs.length, 5);
        assert.equal(joined.xs.length, 5);
    }

    // Short noisy runs, monotonic steep edges and sub-2px wiggles keep the exact envelope.
    {
        const { xs, ys, raw } = columns([
            [0, 20, -20, 0],
            [0, 15, -15, 0],
            [0, 40, 80, 120],
            [120, 121, 120.5],
            [130, 140, 150]
        ]);
        const banded = jitterBands(xs, ys, raw);
        assert.deepStrictEqual(banded.bands, []);
        const exact = [...envelopeIndices(xs, ys, raw)];
        assert.deepStrictEqual(
            [...banded.xs],
            exact.map((i) => xs[i])
        );
        assert.deepStrictEqual(
            [...banded.ys],
            exact.map((i) => ys[i])
        );
    }

    // Failed samples split both the line and the band runs.
    {
        const noisy = [0, 9, -9, 0];
        const { xs, ys, raw } = columns([noisy, noisy, noisy, [null], noisy, noisy, noisy]);
        const banded = jitterBands(xs, ys, raw);
        assert.equal(banded.bands.length, 2);
        assert.equal(banded.ys.filter(Number.isNaN).length, 1);
        assert.deepStrictEqual(jitterBands([], [], []), { xs: new Float64Array(), ys: new Float64Array(), bands: [] });
    }

    // Painting: banded curves fill a translucent band and keep the configured dash on the trend line.
    {
        const dom = new JSDOM('<div id="chartEmpty"></div><span id="points"></span><span id="range"></span>');
        const calls = [];
        const ctx = new Proxy(
            {},
            {
                get: (target, key) =>
                    key in target
                        ? target[key]
                        : key === "measureText"
                          ? () => ({ width: 40 })
                          : (...args) => {
                                for (const value of args)
                                    if (typeof value === "number")
                                        assert.ok(Number.isFinite(value), key + " received non-finite coordinate");
                                calls.push([key, ctx.globalAlpha, ...args]);
                            },
                set: (target, key, value) => {
                    target[key] = value;
                    return true;
                }
            }
        );
        const arr = Array.from({ length: 4000 }, (_, i) => ({ t: i, v: i % 2 ? 1 : -1 }));
        arr[3000] = { t: 3000, v: null };
        const state = { x: { min: 0, max: 3999 }, y: { min: -2, max: 2 }, autoY: false };
        const options = {
            canvas: { clientWidth: 600, clientHeight: 300 },
            ctx,
            chartState: state,
            norm: false,
            series: [{ item: { name: "imu" }, idx: 0, arr }],
            hasBounds: true,
            pixelRatio: 1,
            style: { fontFamily: "sans-serif", getPropertyValue: () => "" },
            elements: Object.fromEntries(
                ["chartEmpty", "points", "range"].map((id) => [id, dom.window.document.getElementById(id)])
            ),
            VP,
            padRange: (min, max) => ({ min: min - 1, max: max + 1 }),
            fmtNum: String,
            colorFor: () => "red",
            styleFor: () => ({ color: "red", line: "dashed" }),
            formatChartTime: String,
            t: (key) => key
        };
        paint({ ...options, jitterBands: true });
        const curve = state.curveGeometry.value[0];
        assert.ok(curve.banded && !curve.drawing);
        assert.ok(curve.banded.bands.length >= 2, "the null sample splits the band");
        const fills = calls.filter(([op, alpha]) => op === "fill" && alpha < 1);
        assert.equal(fills.length, curve.banded.bands.length);
        assert.ok(calls.some(([op, , dash]) => op === "setLineDash" && dash.length === 2));
        const lineTos = calls.filter(([op]) => op === "lineTo").length;
        assert.ok(
            calls.some(([op]) => op === "arc"),
            "latest sample keeps its marker"
        );

        calls.length = 0;
        paint({ ...options, jitterBands: false });
        assert.ok(state.curveGeometry.value[0].drawing, "turning the option off rebuilds the plain envelope");
        assert.ok(!calls.some(([op, alpha]) => op === "fill" && alpha < 1));
        assert.ok(calls.filter(([op]) => op === "lineTo").length > lineTos);

        // Scrolling epoch timestamps by fractional pixels, or growing the span as "All" does on every commit, must not
        // regroup columns, or spikes flicker between band and line.
        const epoch = 1.8e12;
        const spiky = Array.from({ length: 400 }, (_, i) => ({
            t: epoch + 1000 + i * 5.3,
            v: i % 23 ? Math.sin(i * 1.9) * 0.3 + ((i * 7) % 11) / 20 : -3
        }));
        function bandedAt(shift, grow = 0) {
            const min = epoch + shift,
                shifted = { x: { min, max: min + 3999 + grow }, y: { min: -4, max: 2 }, autoY: false };
            paint({
                ...options,
                chartState: shifted,
                jitterBands: true,
                series: [{ item: { name: "imu" }, idx: 0, arr: spiky }]
            });
            const { ys, bands } = shifted.curveGeometry.value[0].banded;
            return JSON.stringify([bands.map((band) => [...band.top, ...band.bottom]), [...ys]]);
        }
        const anchored = bandedAt(0);
        for (let k = 1; k < 20; k++) assert.equal(bandedAt(k * 0.37), anchored, "scroll offset " + k * 0.37);
        // 3999-4799 ms over 518 px stays within one power-of-two bin size (8 ms).
        for (let grow = 40; grow <= 800; grow += 40) assert.equal(bandedAt(0, grow), anchored, "span growth " + grow);
    }

    // Toolbar: the gear ends the toolbar, opens a popover and persists the option.
    {
        const page = render(getLiveWatchContent({}, "zh"));
        try {
            const doc = page.document,
                toggle = doc.getElementById("chartSettingsToggle"),
                popup = doc.getElementById("chartSettingsPopup"),
                option = doc.getElementById("jitterBands");
            assert.equal(doc.getElementById("chartSettings").nextElementSibling, null);
            assert.equal(toggle.textContent.trim(), "", "icon-only button");
            assert.equal(toggle.getAttribute("aria-label"), "绘图设置");
            assert.ok(popup.hidden && option.checked, "optimisation defaults on");
            toggle.click();
            assert.ok(!popup.hidden);
            assert.equal(toggle.getAttribute("aria-expanded"), "true");
            option.checked = false;
            option.dispatchEvent(new page.window.Event("change"));
            assert.equal(page.getState().jitterBands, false);
            doc.body.dispatchEvent(new page.window.Event("pointerdown", { bubbles: true }));
            assert.ok(popup.hidden);
            toggle.click();
            doc.getElementById("chartSettings").dispatchEvent(
                new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
            );
            assert.ok(popup.hidden);
            page.assertHealthy();
        } finally {
            page.close();
        }
        const restored = render(getLiveWatchContent({}, "en"), { jitterBands: false });
        try {
            assert.equal(restored.document.getElementById("jitterBands").checked, false);
            assert.equal(restored.document.getElementById("chartSettingsToggle").title, "Chart settings");
            restored.assertHealthy();
        } finally {
            restored.close();
        }
    }
}

// Per-variable number bases, exact values and persistence
async function numberBases() {
    const html = getLiveWatchContent({}, "en");
    const graph = render(html);
    try {
        const w = graph.window;
        const doc = graph.document;
        const scalar = (name, type = "u32") => ({ name, type, address: 0x20000000, size: 4 });
        const items = [scalar("a"), scalar("b"), scalar("fraction", "f32"), scalar("wide", "u64")];
        graph.send({ type: "watchList", items });
        const samples = [
            { name: "a", value: 26, t: 1000 },
            { name: "b", value: 26, t: 1000 },
            { name: "fraction", value: 1.5, t: 1000 },
            { name: "wide", value: Number("18446744073709551615"), valueText: "18446744073709551615", t: 1000 }
        ];
        graph.send({ type: "chartValues", samples });
        w.updateValues();
        const value = (name) => doc.querySelector(`[data-series-name="${name}"] .var-value`).textContent;
        const open = (name) => {
            doc.querySelector(`[data-series-name="${name}"]`).dispatchEvent(
                new w.MouseEvent("contextmenu", { bubbles: true })
            );
        };
        const base = (radix) => doc.querySelector(`[data-radix="${radix}"]`).click();
        const messageCount = graph.messages.length;
        w.chartState.hits = samples.slice(0, 2).map((sample) => ({ name: sample.name, point: { v: sample.value } }));
        w.controls.refresh();
        open("a");
        base(16);
        w.controls.refresh();
        assert.equal(value("a"), "0x1A");
        assert.equal(value("b"), "26", "changing a never changes b");
        assert.deepEqual(
            [...doc.querySelectorAll(".curve-hit")].map((row) => row.textContent),
            ["a: 0x1A", "b: 26"],
            "unchanged hover hits refresh with each variable's own base"
        );
        assert.equal(graph.messages.length, messageCount, "base selection stays in the current webview");
        open("b");
        assert.equal(doc.querySelector('[data-radix="10"]').getAttribute("aria-pressed"), "true");
        base(2);
        assert.equal(value("b"), "0b11010");
        assert.equal(value("a"), "0x1A");
        open("fraction");
        base(16);
        assert.equal(value("fraction"), "0x1.8");
        base(2);
        assert.equal(value("fraction"), "0b1.1");
        open("wide");
        base(16);
        assert.equal(value("wide"), "0xFFFFFFFFFFFFFFFF", "64-bit values retain exact digits");
        base(2);
        assert.equal(value("wide"), "0b" + "1".repeat(64));
        assert.equal(fmtExact(-26, null, null, 16), "-0x1A");
        assert.equal(fmtExact(null, null, null, 16), "—");
        assert.equal(fmtExact(null, "unavailable", null, 16), "unavailable");
        assert.equal(fmtExact(NaN, null, null, 16), "—");
        assert.equal(fmtExact(26, null, "ENUM_LABEL", 16), "0x1A");
        const saved = graph.getState();
        for (const [name, radix] of [
            ["a", 8],
            ["a", "16"],
            ["missing", 16]
        ])
            w.chartAction("radix", { name, radix });
        assert.deepEqual(graph.getState().numberBases, saved.numberBases);
        const restored = render(html, saved);
        try {
            restored.send({ type: "watchList", items });
            restored.send({ type: "chartValues", samples });
            restored.window.updateValues();
            assert.equal(restored.document.querySelector('[data-series-name="a"] .var-value').textContent, "0x1A");
        } finally {
            restored.close();
        }
        open("a");
        base(10);
        assert.equal(value("a"), "26");
        assert.equal(value("b"), "0b11010");
        w.removeVar("b");
        assert.equal(graph.getState().numberBases.b, undefined);
        graph.assertHealthy();
    } finally {
        graph.close();
    }
    const members = ["roll", "pitch"].map((name, index) => ({
        name,
        offset: index * 4,
        watchType: "f32",
        byteSize: 4,
        value: 1.5
    }));
    const nested = render(html);
    try {
        nested.send({
            type: "watchList",
            items: [
                {
                    name: "imu.angle",
                    address: 0x20000000,
                    isComposite: true,
                    compositeLayout: { kind: "struct", byteSize: 8, members }
                },
                { name: "imu.angle.roll", address: 0x20000000, type: "f32", size: 4 }
            ]
        });
        nested.send({ type: "liveCompositeSample", samples: [{ name: "imu.angle", tree: { members }, t: 1000 }] });
        nested.window.updateValues();
        const row = nested.document.querySelector('[data-series-name="imu.angle.roll"]');
        row.dispatchEvent(new nested.window.MouseEvent("contextmenu", { bubbles: true }));
        nested.document.querySelector('[data-radix="16"]').click();
        assert.equal(row.querySelector(".member-value").textContent, "0x1.8");
        const values = [...nested.document.querySelectorAll(".member-value")].map((cell) => cell.textContent);
        assert.deepEqual(values, ["0x1.8", "1.5"], "a member preference does not affect its siblings");
        nested.window.chartAction("radix", { name: "imu.angle", radix: 16 });
        assert.equal(nested.getState().numberBases["imu.angle"], undefined, "composites reject base changes");
        nested.window.removeVar("imu.angle");
        assert.deepEqual(nested.getState().numberBases, {}, "removing a parent clears descendant preferences");
        nested.assertHealthy();
    } finally {
        nested.close();
    }
    console.log("Per-variable waveform number bases, exact values and persistence tests passed");
}

async function temporaryGain() {
    const html = getLiveWatchContent({}, "en");
    const graph = render(html);
    const other = render(html);
    try {
        const w = graph.window;
        const doc = graph.document;
        const items = [
            { name: "a", type: "f32", address: 0x20000000, size: 4 },
            { name: "b", type: "u32", address: 0x20000004, size: 4 },
            { name: "ptr", type: "u32", address: 0x20000008, size: 4, isPointer: true }
        ];
        graph.send({ type: "watchList", items });
        other.send({ type: "watchList", items });
        const host = chartHistoryHost(graph);
        for (const [t, value] of [
            [1000, 2],
            [1100, 4],
            [1200, 8]
        ])
            host.samples([{ name: "a", value, t }]);
        w.chartAction("focus", "a");
        host.draw();
        const value = () => doc.querySelector('[data-series-name="a"] .var-value').textContent;
        const open = (name = "a") =>
            doc
                .querySelector(`[data-series-name="${name}"]`)
                .dispatchEvent(new w.MouseEvent("contextmenu", { bubbles: true }));
        open();
        const input = doc.querySelector(".series-gain-input");
        const enter = (text) => {
            input.value = text;
            input.dispatchEvent(new w.Event("input", { bubbles: true }));
        };
        assert.equal(input.value, "1");
        const step = (label) => doc.querySelector(`[aria-label="${label}"]`).click();
        for (let i = 0; i < 10; i++) step("Increase gain");
        assert.equal(input.value, "2", "decimal steps have no accumulated binary tail");
        step("Decrease gain");
        assert.equal(input.value, "1.9");
        enter("2");
        assert.equal(value(), "16", "valid input updates the sidebar immediately");
        assert.equal(other.window.eval("seriesGain").get("a"), 1);
        for (const invalid of ["", "NaN", "Infinity", "1e309", "-"]) {
            enter(invalid);
            assert.equal(value(), "16");
            input.dispatchEvent(new w.Event("blur"));
            assert.equal(input.value, "2");
        }
        const raw = JSON.stringify(w.chartData());
        const requests = graph.messages.filter((m) => m.type === "chartViewport").length;
        host.draw();
        assert.deepEqual(
            Array.from(w.chartState.curveGeometry.value[0].raw, (p) => p.v),
            [4, 8, 16]
        );
        assert.equal(w.chartState.rangeStats.vMin, 4);
        assert.equal(w.chartState.rangeStats.vMax, 16);
        const geometry = w.chartState.curveGeometry;
        const curve = geometry.value[0];
        w.chartState.pointer = { x: curve.xs[1] + curve.dx, y: curve.ys[1] + curve.dy };
        host.draw();
        assert.ok(doc.getElementById("curveTooltip").textContent.includes("a: 8"), "hover multiplies only once");
        assert.strictEqual(w.chartState.curveGeometry, geometry, "hover reuses the scaled geometry cache");
        assert.equal(graph.messages.filter((m) => m.type === "chartViewport").length, requests);
        assert.equal(JSON.stringify(w.chartData()), raw, "display changes never alter the raw viewport");
        enter("0.125");
        doc.querySelector('[data-radix="16"]').click();
        assert.equal(value(), "0x1");
        enter("0.3");
        assert.equal(value(), "2.4", "fractional products use decimal even in HEX mode");
        doc.querySelector('[data-radix="10"]').click();
        input.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        assert.equal(input.value, "0.3");
        doc.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        assert.ok(doc.querySelector(".series-menu").classList.contains("hidden"));
        assert.equal(doc.activeElement.dataset.seriesName, "a");
        open("ptr");
        assert.equal(doc.querySelector(".series-gain"), null, "pointer addresses have no gain control");
        w.freezeChart();
        host.pump();
        host.draw();
        const frozen = JSON.stringify(w.chartData());
        w.chartAction("gain", { name: "a", gain: -2 });
        host.draw();
        assert.equal(w.eval("state").frozen, true);
        assert.equal(w.chartState.rangeStats.vMin, -16);
        assert.equal(w.chartState.rangeStats.vMax, -4);
        assert.equal(JSON.stringify(w.chartData()), frozen);
        w.chartState.autoY = false;
        w.chartState.y = { min: -100, max: 100 };
        w.chartAction("gain", { name: "a", gain: 3 });
        host.draw();
        assert.deepEqual({ ...w.chartState.y }, { min: -100, max: 100 }, "manual Y limits remain fixed");
        doc.getElementById("norm").click();
        host.draw();
        const normal = Array.from(w.chartState.curveGeometry.value[0].ys);
        w.chartAction("gain", { name: "a", gain: -3 });
        host.draw();
        const inverted = Array.from(w.chartState.curveGeometry.value[0].ys);
        assert.ok(normal[0] > normal[2] && inverted[0] < inverted[2], "negative gain flips normalized geometry");
        w.chartAction("gain", { name: "a", gain: 0 });
        host.draw();
        const flat = Array.from(w.chartState.curveGeometry.value[0].ys);
        assert.ok(flat.every((y) => y === flat[0]));
        doc.getElementById("norm").click();
        w.chartAction("gain", { name: "a", gain: 2 });
        w.resumeChart();
        host.pump();
        host.samples([{ name: "a", value: 5, t: 1300 }]);
        w.updateValues();
        host.draw();
        assert.equal(value(), "10", "future samples use the current display gain");
        assert.equal(w.eval("state").latest.a, 5);
        w.chartState.smoothFollowing = true;
        w.chartAction("gain", { name: "a", gain: 3 });
        assert.equal(w.chartState.rangeStats, null, "gain invalidates held smooth-follow Y statistics");
        w.chartState.smoothFollowing = false;
        host.samples([{ name: "a", value: Number.MAX_VALUE, t: 1400 }]);
        w.updateValues();
        w.eval("state").remoteHistory.view.receivedAt = -Infinity;
        host.draw();
        assert.equal(value(), "—");
        assert.equal(w.chartState.curveGeometry.value[0].raw.at(-1).v, null, "overflow is a curve gap");
        assert.equal(w.eval("state").latest.a, Number.MAX_VALUE);
        w.chartAction("gain", { name: "a", gain: 2 });
        w.saveUi();
        const saved = graph.getState();
        assert.equal(saved.gain, undefined);
        const restored = render(html, { ...saved, gain: { values: { a: 99 } } });
        try {
            restored.send({ type: "watchList", items });
            assert.equal(restored.window.eval("seriesGain").get("a"), 1, "restoration ignores gain settings");
        } finally {
            restored.close();
        }
        w.chartAction("hideAll");
        w.chartAction("showAll");
        assert.equal(w.eval("seriesGain").get("a"), 2, "hiding preserves transient gain");
        w.removeVar("a");
        assert.equal(w.eval("seriesGain").get("a"), 1);
        graph.assertHealthy();
    } finally {
        graph.close();
        other.close();
    }

    const nested = render(html);
    try {
        const members = ["x", "y"].map((name, i) => ({ name, offset: i * 4, watchType: "f32", byteSize: 4, value: 2 }));
        nested.send({
            type: "watchList",
            items: [
                {
                    name: "object",
                    address: 0x20000000,
                    isComposite: true,
                    compositeLayout: { kind: "struct", byteSize: 8, members }
                },
                { name: "object.x", address: 0x20000000, type: "f32", size: 4 }
            ]
        });
        nested.send({ type: "liveCompositeSample", samples: [{ name: "object", tree: { members }, t: 1000 }] });
        nested.window.chartAction("gain", { name: "object.x", gain: 2 });
        assert.deepEqual(
            Array.from(nested.document.querySelectorAll(".member-value"), (cell) => cell.textContent),
            ["4", "2"]
        );
        nested.window.removeVar("object");
        assert.equal(nested.window.eval("seriesGain").get("object.x"), 1, "removing parents clears child gains");
    } finally {
        nested.close();
    }
}

// Rendering, viewport and empty states
async function presentation() {
    const dom = new JSDOM('<div id="chartEmpty"></div><span id="points"></span><span id="range"></span>');
    try {
        const calls = [];
        const ctx = new Proxy(
            {},
            {
                get: (target, key) =>
                    target[key] ||
                    (key === "measureText"
                        ? () => ({ width: 40 })
                        : (...args) => {
                              for (const value of args)
                                  if (typeof value === "number")
                                      assert.ok(Number.isFinite(value), key + " received non-finite coordinate");
                              calls.push([key, ...args]);
                          }),
                set: (target, key, value) => {
                    target[key] = value;
                    return true;
                }
            }
        );
        const canvas = { clientWidth: 600, clientHeight: 300, width: 0, height: 0 };
        const elements = Object.fromEntries(
            ["chartEmpty", "points", "range"].map((id) => [id, dom.window.document.getElementById(id)])
        );
        const state = { x: { min: 100, max: 200 }, y: { min: 0, max: 10 }, autoY: true, pointer: { x: 150, y: 100 } };
        const options = {
            canvas,
            ctx,
            chartState: state,
            norm: false,
            series: [
                {
                    item: { name: "tick" },
                    idx: 0,
                    arr: [
                        { t: 90, v: 1 },
                        { t: 100, v: 2 },
                        { t: 150, v: 4 },
                        { t: 210, v: 7 }
                    ]
                }
            ],
            hasBounds: true,
            pixelRatio: 2,
            style: { fontFamily: "sans-serif", getPropertyValue: () => "" },
            elements,
            VP,
            padRange: (min, max) => ({ min: min - 1, max: max + 1 }),
            fmtNum: String,
            colorFor: () => "red",
            formatChartTime: String,
            t: (key, params) => key + (params?.n ?? "")
        };
        paint(options);
        assert.strictEqual(canvas.width, 1200);
        assert.strictEqual(canvas.height, 600);
        assert.strictEqual(elements.points.textContent, "lw.points2");
        assert.ok(elements.chartEmpty.classList.contains("hidden"));
        assert.ok(calls.some(([op]) => op === "arc"));
        assert.ok(calls.some(([op]) => op === "setLineDash"));
        paint({ ...options, norm: true });
        assert.strictEqual(elements.range.textContent, "lw.normalized");
        state.pointer = { x: -1, y: -1 };
        state.autoY = false;
        paint(options);
        paint({ ...options, hasBounds: false });
        assert.strictEqual(elements.points.textContent, "lw.points0");
        paint({ ...options, series: [] });
        assert.strictEqual(elements.chartEmpty.classList.contains("hidden"), false);
        state.x = { min: 1000, max: 2000 };
        paint(options);
        assert.strictEqual(elements.range.textContent, "-");
        paint({ ...options, canvas: { clientWidth: 0, clientHeight: 0 } });

        for (const base of [9007199254740992n, -9223372036854775808n, 18446744073709551614n]) {
            const exact = [base, base + 1n];
            const arr = exact.map((v, i) => ({ t: 100 + i * 100, v: Number(v), valueText: String(v) }));
            state.x = { min: 100, max: 200 };
            state.autoY = true;
            calls.length = 0;
            paint({ ...options, series: [{ item: { name: "wide" }, idx: 0, arr }] });
            assert.equal(state.y.max - state.y.min, 3, "adjacent integers must remain one unit apart before padding");
            assert.ok(elements.range.textContent.includes(String(base - 1n)), "axis retains the exact large baseline");
            assert.ok(elements.range.textContent.includes(String(base + 2n)));
            assert.deepStrictEqual(
                arr.map((p) => p.valueText),
                exact.map(String),
                "drawing must not mutate CSV history"
            );
            const point = calls.find(([op]) => op === "arc");
            assert.ok(point, "large integers still produce drawable coordinates");
            paint({
                ...options,
                series: [
                    {
                        item: { name: "wide" },
                        idx: 0,
                        arr: [{ t: 0, v: Number(-base), valueText: String(-base) }, ...arr]
                    }
                ]
            });
            assert.equal(state.y.max - state.y.min, 3, "offscreen history must not erase visible one-unit changes");
            state.autoY = true;
            paint({
                ...options,
                padRange: (min, max) => ({ min: min - 0.08, max: max + 0.08 }),
                series: [{ item: { name: "wide" }, idx: 0, arr }]
            });
            const expectedMin = base > 0n ? String(base - 1n) + ".92" : String(base) + ".08";
            assert.ok(elements.range.textContent.startsWith(expectedMin), "fractional ticks retain the exact baseline");
            paint({ ...options, norm: true, series: [{ item: { name: "wide" }, idx: 0, arr }] });
            assert.equal(elements.range.textContent, "lw.normalized");
        }
    } finally {
        dom.window.close();
    }
    console.log("Chart rendering, viewport and empty-state tests passed");
}

// Translation geometry, exact axes, gaps, smooth follow and adaptive frame cadence
async function smoothRender() {
    function geometryScenario(run) {
        const page = render('<div id="chartEmpty"></div><span id="points"></span><span id="range"></span>');
        const calls = [];
        const ctx = new Proxy(
            {},
            {
                get(target, key) {
                    if (key in target) return target[key];
                    if (key === "measureText") return (text) => ({ width: String(text).length * 7 });
                    return (...args) => calls.push([key, ...args]);
                }
            }
        );
        const state = { x: { min: 100, max: 200 }, y: { min: 0, max: 20 }, autoY: false };
        const series = [
            {
                item: { name: "a" },
                idx: 0,
                arr: Array.from({ length: 301 }, (_, t) => ({ t, v: 10 + Math.sin(t / 10) }))
            }
        ];
        const options = {
            canvas: { clientWidth: 800, clientHeight: 400 },
            ctx,
            chartState: state,
            series,
            norm: false,
            hasBounds: true,
            pixelRatio: 1,
            style: { fontFamily: "sans-serif", getPropertyValue: () => "" },
            elements: Object.fromEntries(
                ["chartEmpty", "points", "range"].map((id) => [id, page.document.getElementById(id)])
            ),
            VP,
            padRange: (min, max) => ({ min: min - 1, max: max + 1 }),
            fmtNum: String,
            colorFor: () => "red",
            inspection: I,
            formatChartTime: String,
            t: String
        };
        function draw() {
            calls.length = 0;
            paint(options);
            return state.curveGeometry;
        }
        try {
            run({ state, series, options, calls, draw });
        } finally {
            page.close();
        }
    }

    geometryScenario(({ state, series, options, calls, draw }) => {
        const original = draw(),
            prepared = state.prepared;
        const curve = original.value[0],
            index = curve.raw.indexOf(series[0].arr[150]);
        assert.ok(curve.xs instanceof Float64Array && curve.ys instanceof Float64Array);
        assert.ok(curve.drawing instanceof Uint32Array);
        assert.strictEqual(curve.raw[index], series[0].arr[150]);
        const before = I.pointAt(curve, index);
        const oldDot = calls.find(([op]) => op === "arc");
        state.x = { min: 110, max: 210 };
        assert.strictEqual(draw(), original, "a translation inside the margin reuses geometry");
        assert.strictEqual(state.prepared, prepared, "panning reuses integer preparation");
        const after = I.pointAt(curve, index);
        assert.ok(Math.abs(after.x - before.x + state.geometry.pw / 10) < 1e-9);
        assert.strictEqual(after.y, before.y);
        const dot = calls.find(([op]) => op === "arc");
        assert.strictEqual(dot[1], oldDot[1], "the last visible sample stays at the right edge");
        assert.strictEqual(dot[2], I.pointAt(curve, curve.raw.indexOf(series[0].arr[210])).y);
        const cachedHit = I.hit(original.value, after)[0];
        state.curveGeometry = null;
        const fresh = draw();
        assert.strictEqual(I.hit(fresh.value, after)[0].point, cachedHit.point);
        assert.strictEqual(cachedHit.point, series[0].arr[150]);
        state.y = { min: 1, max: 21 };
        assert.strictEqual(draw(), fresh, "pure y translation reuses geometry");
        state.y.max++;
        const scaled = draw();
        assert.notStrictEqual(scaled, fresh, "changing the y span rebuilds");
        state.x.max++;
        assert.notStrictEqual(draw(), scaled, "zoom rebuilds");
        const zoomed = state.curveGeometry;
        options.pixelRatio = 2;
        assert.notStrictEqual(draw(), zoomed, "DPR changes rebuild");
        const resized = state.curveGeometry;
        state.x = { min: 250, max: 351 };
        assert.notStrictEqual(draw(), resized, "leaving the built window rebuilds");
    });

    geometryScenario(({ state, series, calls, draw }) => {
        series[0].arr = [100, 120, 140, 150, 160, 180, 200, 220].map((t) => ({ t, v: t === 150 ? null : 10 }));
        series.push({
            item: { name: "a" },
            idx: 0,
            arr: [
                { t: 225, v: 10 },
                { t: 230, v: 11 }
            ]
        });
        const original = draw();
        state.x = { min: 130, max: 230 };
        assert.strictEqual(draw(), original);
        // After clip: one move on either side of the null, then a separate segment's move.
        const clip = calls.findIndex(([op]) => op === "clip");
        const paths = calls.slice(clip + 1).filter(([op]) => op === "moveTo" || op === "lineTo");
        assert.deepStrictEqual(
            paths.map(([op]) => op),
            ["moveTo", "lineTo", "moveTo", "lineTo", "lineTo", "lineTo", "moveTo", "lineTo"]
        );
        const x = state.geometry.padL + state.geometry.pw * 0.2;
        assert.strictEqual(
            I.hit(original.value, { x, y: I.pointAt(original.value[0], 0).y }, 1).length,
            0,
            "missing samples cannot be hit through a bridged segment"
        );
        const dots = calls.filter(([op]) => op === "arc");
        assert.strictEqual(dots.at(-1)[1], state.geometry.padL + state.geometry.pw);
    });

    // Sparse samples (slow probes): while smooth following, the marker rides the drawn line at the right edge instead of
    // sliding left from the last visible sample and snapping back when the next one crosses the trailing edge.
    geometryScenario(({ state, series, options, calls, draw }) => {
        series[0].arr = Array.from({ length: 31 }, (_, i) => ({ t: i * 10, v: i % 2 ? 12 : 8 }));
        const edge = () => state.geometry.padL + state.geometry.pw;
        const dots = [];
        state.smoothFollowing = true;
        for (let max = 200; max <= 210; max += 2.5) {
            state.x = { min: max - 100, max };
            draw();
            const dot = calls.find(([op]) => op === "arc");
            assert.ok(Math.abs(dot[1] - edge()) < 1e-9, "the following marker stays on the right edge");
            dots.push(dot[2]);
        }
        const y = (v) => state.geometry.padT + ((state.y.max - v) * state.geometry.ph) / 20;
        assert.ok(
            Math.abs(dots[0] - y(8)) < 1e-9 && Math.abs(dots[2] - y(10)) < 1e-9 && Math.abs(dots[4] - y(12)) < 1e-9
        );
        options.jitterBands = true;
        state.x = { min: 105, max: 205 };
        draw();
        assert.ok(Math.abs(calls.find(([op]) => op === "arc")[1] - edge()) < 1e-9, "banded curves pin the marker too");
        options.jitterBands = false;
        state.smoothFollowing = false;
        draw();
        const dot = calls.find(([op]) => op === "arc");
        assert.ok(dot[1] < edge() - 1, "static views keep the marker on the last visible sample");
    });

    // Banded noisy curves keep the right-edge dot on the smoothed trend line even beyond the last column center,
    // and identical-x segments never emit NaN markers.
    geometryScenario(({ state, series, options, calls, draw }) => {
        series[0].arr = Array.from({ length: 2401 }, (_, i) => ({ t: i, v: i % 2 ? 12 : -8 }));
        state.x = { min: 0, max: 2800 };
        state.smoothFollowing = true;
        options.jitterBands = true;
        draw();
        const banded = state.curveGeometry.value[0].banded;
        assert.ok(banded && banded.bands.length >= 1);
        const dot = calls.find(([op]) => op === "arc");
        const lastTrendX = banded.xs.at(-1) + state.curveGeometry.value[0].dx;
        const lastTrendY = I.screenY(state.curveGeometry.value[0], banded.ys.at(-1));
        assert.ok(Math.abs(dot[1] - lastTrendX) < 1e-9 && Math.abs(dot[2] - lastTrendY) < 1e-9);

        calls.length = 0;
        options.jitterBands = false;
        options.series = [
            {
                item: { name: "a" },
                idx: 0,
                arr: [
                    { t: 100, v: 5 },
                    { t: 200, v: 5 },
                    { t: 200, v: 15 },
                    { t: 300, v: 15 }
                ]
            }
        ];
        state.x = { min: 100, max: 200 };
        state.smoothFollowing = true;
        draw();
        assert.ok(Number.isFinite(calls.find(([op]) => op === "arc")[2]));
    });

    geometryScenario(({ state, series, options, draw }) => {
        const base = 18446744073709551000n;
        series[0].arr = Array.from({ length: 301 }, (_, t) => ({
            t,
            v: t === 150 ? null : Number(base + BigInt(t)),
            valueText: t === 150 ? null : String(base + BigInt(t))
        }));
        state.autoY = true;
        const original = draw(),
            prepared = state.prepared;
        assert.strictEqual(options.elements.range.textContent, `${base + 99n} ～ ${base + 201n}`);
        state.x = { min: 110, max: 210 };
        assert.strictEqual(draw(), original, "autoY translation with unchanged span reuses geometry");
        assert.strictEqual(state.prepared, prepared);
        assert.strictEqual(options.elements.range.textContent, `${base + 109n} ～ ${base + 211n}`);
    });

    scenario("Short split charts keep axis labels separated and time labels inside the canvas", () => {
        geometryScenario(({ options, calls, draw }) => {
            options.canvas.clientWidth = 300;
            options.canvas.clientHeight = 106;
            draw();
            const labels = calls.filter(([op]) => op === "fillText");
            const values = labels.filter(([, label]) => !label.includes(":"));
            assert.strictEqual(values[0][1], "20");
            assert.strictEqual(values.at(-1)[1], "0");
            for (let i = 1; i < values.length; i++) assert.ok(values[i][3] - values[i - 1][3] >= 14);
            const times = labels.filter(([, label]) => label.includes(":"));
            assert.ok(times.length >= 2);
            let right = 0;
            for (const [, label, x] of times) {
                const half = options.ctx.measureText(label).width / 2;
                assert.ok(x - half > right);
                right = x + half;
                assert.ok(right <= options.canvas.clientWidth);
            }
        });
    });

    scenario("automatic Y motion reuses fitted geometry and hit coordinates", () => {
        geometryScenario(({ state, series, options, calls, draw }) => {
            state.autoY = true;
            state.fitMode = "fill";
            state.smoothFollowing = true;
            state.smoothCommit = 1;
            options.smoothY = true;
            options.jitterBands = true;
            options.now = 0;
            draw();
            options.series = series.map((part) => ({ ...part, arr: part.arr.map((p) => ({ ...p, v: p.v * 3 })) }));
            state.smoothCommit++;
            const previous = state.curveGeometry;
            options.now = 16;
            const geometry = draw();
            const firstScale = geometry.value[0].yScale;
            assert.notStrictEqual(geometry, previous);
            assert.ok(state.yFitMotion.pending);
            for (let frame = 2; frame <= 36; frame++) {
                options.now = frame * 16;
                assert.strictEqual(draw(), geometry);
                const curve = geometry.value[0];
                const index = curve.raw.findIndex((p) => p.t === state.x.max);
                const point = I.pointAt(curve, index);
                const expectedY =
                    state.geometry.padT + ((state.y.max - point.raw.v) * state.geometry.ph) / VP.span(state.y);
                assert.ok(Math.abs(point.y - expectedY) < 1e-8);
                assert.equal(I.hit(geometry.value, point, 1)[0].point, point.raw);
                assert.ok(Math.abs(calls.find(([op]) => op === "arc")[2] - point.y) < 1e-8);
            }
            assert.notStrictEqual(geometry.value[0].yScale, firstScale);
        });
    });

    function followScenario(run, reduced = false, sample = (_time, index) => Math.sin(index / 20)) {
        let now = 10000,
            callback,
            drawCost = 0,
            paints = 0;
        const page = render(
            getLiveWatchContent({}, "en"),
            {},
            {
                beforeParse(w) {
                    w.performance.now = () => now;
                    w.requestAnimationFrame = (fn) => {
                        callback = fn;
                        return 1;
                    };
                    w.matchMedia = () => ({ matches: reduced });
                }
            }
        );
        const w = page.window;
        Object.defineProperties(w.canvas, { clientWidth: { value: 800 }, clientHeight: { value: 400 } });
        // Timeline snapping tolerance is 8 track pixels; give the track a realistic width.
        Object.defineProperty(w.document.getElementById("chartTimeline"), "clientWidth", { value: 800 });
        page.send({ type: "watchList", items: [{ name: "a", type: "f32", address: 0x20000000 }] });
        const origin = 1700000000000;
        let dataMax = origin + 100000;
        function status() {
            page.send({
                type: "chartHistoryStatus",
                historyRevision: w.historyRevision,
                revision: dataMax,
                bounds: { min: origin, max: dataMax }
            });
        }
        status();
        w.syncTimeBounds();
        w.applyWindowPreset("10");
        const originalPaint = w.EmberProbeChart.paint;
        w.EmberProbeChart.paint = (options) => {
            paints++;
            originalPaint(options);
            now += drawCost;
        };
        function frame(ms = 16) {
            now += ms;
            callback(now);
        }
        function answer() {
            const request = w.eval("state").remoteHistory.inFlight;
            assert.ok(request);
            page.send({
                type: "chartViewportResult",
                requestId: request.requestId,
                historyRevision: w.historyRevision,
                revision: dataMax,
                bounds: { min: origin, max: dataMax },
                series: [
                    {
                        name: "a",
                        item: { name: "a", type: "f32", address: 0x20000000 },
                        arr: Array.from({ length: 801 }, (_, i) => ({
                            t: dataMax - 16000 + i * 20,
                            v: sample(dataMax - 16000 + i * 20 - origin, i)
                        }))
                    }
                ]
            });
            return request;
        }
        function commit(ms = 80, elapsed = ms) {
            dataMax += ms;
            status();
            frame(elapsed);
            if (w.eval("state").remoteHistory.inFlight?.purpose === "overview") {
                answer();
                frame(80);
            }
            // A new revision's detail is generated by the real P0 request scheduler.
            if (!w.eval("state").remoteHistory.inFlight) {
                w.requestChartViewport(w.chartState.x, 800);
            }
            assert.strictEqual(w.eval("state").remoteHistory.inFlight?.purpose, "detail");
            answer();
        }
        // Seed the initial atomic view before starting, so the first live commit has an existing display edge.
        frame(80);
        answer();
        frame(80);
        if (w.eval("state").remoteHistory.inFlight) answer();
        w.running = true;
        try {
            run({
                w,
                page,
                frame,
                answer,
                commit,
                status,
                advanceData: (ms) => {
                    dataMax += ms;
                    status();
                },
                origin,
                get now() {
                    return now;
                },
                get max() {
                    return dataMax;
                },
                get paints() {
                    return paints;
                },
                cost: (ms) => {
                    drawCost = ms;
                }
            });
            page.assertHealthy();
        } finally {
            page.close();
        }
    }

    followScenario((h) => {
        const { w, frame, commit } = h;
        commit();
        frame();
        let previous = w.chartState.x.max;
        for (let batch = 0; batch < 5; batch++) {
            const geometry = w.chartState.curveGeometry,
                stats = w.chartState.rangeStats;
            for (let f = 0; f < 4; f++) {
                frame();
                assert.ok(w.chartState.x.max > previous, "each rendered frame moves forward");
                assert.ok(w.chartState.x.max <= h.max, "the display never runs ahead of committed data");
                assert.strictEqual(w.chartState.curveGeometry, geometry);
                assert.strictEqual(w.chartState.rangeStats, stats, "autoY is held between commits");
                previous = w.chartState.x.max;
            }
            commit(80, 16);
            assert.ok(w.chartState.x.max >= previous, "atomic commits do not rewind the display");
            frame();
            assert.notStrictEqual(w.chartState.rangeStats, stats, "new detail commits refresh autoY statistics");
            previous = w.chartState.x.max;
        }
        for (let f = 0; f < 40; f++) frame();
        assert.strictEqual(w.chartState.x.max, h.max, "stalled data stops exactly at the committed maximum");
        w.chartState.follow = false;
        frame();
        assert.strictEqual(w.chartState.followClock, null);
    });

    for (const mode of ["center", "fill"]) {
        followScenario(
            ({ w, frame, commit }) => {
                commit();
                frame();
                w.viewportController.fit(mode, true);
                frame();
                const originalSpan = w.VP.span(w.chartState.y);
                frame(48);
                for (let batch = 0; batch < 20; batch++) {
                    commit(80, 16);
                    frame();
                    for (let f = 0; f < 3; f++) {
                        const previous = w.chartState.y;
                        frame();
                        const next = w.chartState.y;
                        assert.ok(next.min > previous.min && next.max > previous.max, "Y follows between data commits");
                        assert.ok(Math.abs(w.VP.span(next) - originalSpan) < 1e-6, "a ramp does not change the scale");
                    }
                }
                w.freezeChart();
                const frozenY = { ...w.chartState.y };
                frame(500);
                assert.deepStrictEqual({ ...w.chartState.y }, frozenY, "freezing stops the vertical transition");
            },
            false,
            (time) => time / 10
        );
    }

    for (const disable of [
        (w) => w.freezeChart(),
        (w) => w.applyWindowPreset("0"),
        (w) => {
            w.chartState.drag = {};
        },
        (w) => {
            w.chartState.endpointDrag = {};
        },
        (w) => {
            w.chartState.timelineDrag = true;
        },
        (w) => {
            w.running = false;
        },
        (w) => {
            w.historyRevision++;
        },
        (w) => w.clearHistory(),
        (w) => w.resumeChart(),
        (w) => w.applyWindowPreset("30")
    ])
        followScenario(({ w, commit, frame }) => {
            commit();
            assert.ok(w.chartState.followClock);
            disable(w);
            frame();
            assert.strictEqual(w.chartState.followClock, null, "lifecycle changes stop/reset the display clock");
        });

    followScenario(({ w, commit, frame }) => {
        commit();
        frame();
        assert.strictEqual(w.chartState.followClock, null);
        assert.strictEqual(w.chartState.x.max, w.eval("state").remoteHistory.status.bounds.max);
    }, true);

    followScenario(({ w, commit, frame }) => {
        commit();
        frame();
        assert.ok(w.chartState.x.max < w.eval("state").remoteHistory.status.bounds.max);
        w.matchMedia = () => ({ matches: true });
        frame(80);
        assert.strictEqual(w.chartState.followClock, null);
        assert.strictEqual(
            w.chartState.x.max,
            w.eval("state").remoteHistory.status.bounds.max,
            "enabling reduced motion restores atomic step following"
        );
    });

    for (const freeze of [true, false]) {
        followScenario(({ w, page, commit, frame, advanceData }) => {
            commit();
            frame();
            const x = { ...w.chartState.x };
            const y = { min: -100, max: 100 };
            w.chartState.y = { ...y };
            w.chartState.fitHold = 0;
            advanceData(200);
            if (freeze) {
                w.freezeChart();
                page.send({
                    type: "chartFreezeResult",
                    requestId: w.eval("state").remoteHistory.operation,
                    historyRevision: w.historyRevision,
                    snapshotId: "frozen",
                    bounds: { min: w.chartState.bounds.min, max: w.chartState.bounds.max + 200 }
                });
            } else {
                page.send({ type: "liveStatus", running: false });
            }
            frame(2000);
            assert.deepStrictEqual({ ...w.chartState.x }, x, "pausing retains the displayed time range");
            assert.deepStrictEqual({ ...w.chartState.y }, y, "pausing cancels pending automatic contraction");
            assert.strictEqual(w.chartState.autoY, true);
            w.viewportController.fit("fill", false);
            frame(80);
            assert.notDeepStrictEqual({ ...w.chartState.y }, y, "an explicit fit still applies while paused");
        });
    }

    followScenario(({ w, commit, frame }) => {
        commit();
        w.norm = true;
        frame();
        const stats = w.chartState.rangeStats,
            geometry = w.chartState.curveGeometry;
        frame();
        assert.strictEqual(w.chartState.rangeStats, stats, "normalization ranges are held between commits");
        assert.strictEqual(w.chartState.curveGeometry, geometry);
        w.chartState.followClock = null;
        w.chartState.x = { min: w.chartState.bounds.max - 1000, max: w.chartState.bounds.max };
        w.commitFollowClock({ min: w.chartState.bounds.max - 1000, max: w.chartState.bounds.max });
        assert.strictEqual(w.chartState.followClock.span, 10000, "short initial history preserves the preset duration");
    });

    followScenario((h) => {
        h.commit(5000, 80);
        h.cost(60);
        for (let f = 0; f < 10; f++) h.frame(80);
        assert.ok(h.w.chartState.drawDuration > 40);
        h.cost(0);
        const count = h.paints;
        h.frame(1); // 60 ms of drawing + 1 ms since the last frame start: below the 80 ms cap.
        assert.strictEqual(h.paints, count);
        h.frame(19);
        assert.strictEqual(h.paints, count + 1, "the adaptive interval is capped at 80 ms");
    });

    scenario("a settled live chart skips idle paints and draws again for new data", () => {
        followScenario((h) => {
            h.commit();
            for (let f = 0; f < 10; f++) {
                h.frame(80);
                if (h.w.eval("state").remoteHistory.inFlight) h.answer();
            }
            assert.equal(h.w.chartState.x.max, h.max);
            const count = h.paints;
            for (let f = 0; f < 60; f++) {
                h.status();
                h.frame();
            }
            assert.equal(h.paints, count);
            h.commit();
            h.frame(80);
            assert.ok(h.paints > count);
        });
    });

    scenario("followClock maintains smooth forward motion across a 120 ms commit jitter spike", () => {
        followScenario(({ w, frame, commit }) => {
            for (let i = 0; i < 6; i++) commit(50, 50);
            commit(120, 120);
            for (let i = 0; i < 12; i++) commit(50, 50);
            let prev = w.chartState.x.max;
            for (let f = 0; f < 7; f++) {
                frame(16);
                assert.ok(w.chartState.x.max > prev, `frame ${f} must advance without stalling`);
                prev = w.chartState.x.max;
            }
            commit(120, 16);
            assert.ok(w.chartState.x.max >= prev);
            prev = w.chartState.x.max;
            for (let f = 0; f < 5; f++) {
                commit(50, 50);
                assert.ok(w.chartState.x.max > prev);
                prev = w.chartState.x.max;
            }
        });
    });

    console.log("Translation geometry, exact axes, gaps, smooth follow lifecycle and adaptive frame cadence passed");

    // Timeline: while smooth following, the selected block stays pinned to the right end and does not saw back and forth
    // between the lagging display clock and stepped detail commits.
    followScenario((h) => {
        const { w, frame, commit } = h;
        const fill = w.document.getElementById("chartRangeFill"),
            to = w.document.getElementById("chartToRange"),
            from = w.document.getElementById("chartFromRange");
        commit();
        frame();
        const lefts = [];
        for (let batch = 0; batch < 4; batch++) {
            for (let f = 0; f < 4; f++) {
                frame();
                const right = parseFloat(fill.style.left) + parseFloat(fill.style.width);
                assert.ok(Math.abs(right - 100) < 1e-9, `the block's right edge stays at the end (${right})`);
                assert.strictEqual(to.value, to.max, "the right handle stays at the end");
                lefts.push(Number(from.max) - Number(from.value));
            }
            commit(80, 16);
        }
        // The left handle keeps a constant distance from the right end (one span).
        assert.ok(Math.max(...lefts) - Math.min(...lefts) <= 1, "the left handle moves with the right end");
    });

    // Dragging the left handle while the right end is snapped keeps the right end attached, also as new data arrives.
    followScenario((h) => {
        const { w, frame, commit } = h;
        const from = w.document.getElementById("chartFromRange");
        commit();
        frame();
        assert.ok(w.chartState.x.max < w.chartState.bounds.max);
        w.beginTimelineEndpoint("min", { button: 0, currentTarget: from });
        from.value = String(Number(from.value) - 2000);
        w.updateTimelineEndpoint("min");
        assert.strictEqual(w.chartState.follow, true, "the snapped right end stays attached");
        assert.strictEqual(w.chartState.x.max, w.chartState.bounds.max);
        h.advanceData(500);
        const newer = h.max;
        frame(80);
        assert.strictEqual(w.chartState.bounds.max, newer);
        assert.strictEqual(w.chartState.x.max, newer, "the attached end follows new data while dragging");
        w.endTimelineEndpoint();
        assert.strictEqual(w.chartState.follow, true, "releasing the left handle keeps following");
        for (let f = 0; f < 3; f++) commit(80, 80);
        frame();
        assert.ok(w.chartState.followClock, "smooth following resumes after the drag");
    });

    // Keyboard changes of the left handle (no pointerdown) also keep the right end attached.
    followScenario((h) => {
        const { w, frame, commit } = h;
        const from = w.document.getElementById("chartFromRange");
        commit();
        frame();
        from.value = String(Number(from.value) - 1000);
        w.updateTimelineEndpoint("min");
        assert.strictEqual(w.chartState.follow, true);
        assert.strictEqual(w.chartState.x.max, w.chartState.bounds.max);
    });

    // Starting any interaction from the lagging display first settles on the data edge, so follow detection is exact:
    // a vertical-only pan or zoom anchored at the right end keeps following, like before smooth scrolling.
    followScenario((h) => {
        const { w, frame, commit } = h;
        commit();
        frame();
        assert.ok(w.chartState.x.max < w.chartState.bounds.max);
        const span = w.chartState.x.max - w.chartState.x.min;
        w.settleFollowView();
        assert.strictEqual(w.chartState.followClock, null);
        assert.strictEqual(w.chartState.x.max, w.chartState.bounds.max);
        assert.ok(Math.abs(w.chartState.x.max - w.chartState.x.min - span) < 1e-6, "settling keeps the span");
        w.updateFollowFromView(false);
        assert.strictEqual(w.chartState.follow, true);
    });
}

// Viewport arithmetic
async function zoomRegressions() {
    const page = render(getLiveWatchContent({}, "en"));
    try {
        const w = page.window,
            canvas = page.document.getElementById("chart"),
            host = chartHistoryHost(page);
        page.send({ type: "watchList", items: [{ name: "a", address: 0x20000000, size: 4, type: "u32" }] });
        host.samples([
            { name: "a", value: 1, t: 1000 },
            { name: "a", value: 5, t: 11000 }
        ]);
        host.draw(100);
        canvas.setPointerCapture = () => {};
        canvas.hasPointerCapture = () => false;
        const g = w.chartState.geometry;
        const pointer = (type, dx, dy) =>
            canvas.dispatchEvent(
                Object.assign(
                    new w.MouseEvent(type, {
                        button: 0,
                        clientX: g.padL + g.pw / 2 + dx,
                        clientY: g.padT + g.ph / 2 + dy,
                        cancelable: true
                    }),
                    { pointerId: 7 }
                )
            );
        for (const dx of [1, 30]) {
            w.chartState.autoY = true;
            const before = { ...w.chartState.x };
            pointer("pointerdown", 0, 0);
            pointer("pointermove", dx, 0);
            assert.equal(w.chartState.autoY, true, "horizontal movement preserves automatic Y");
            if (dx === 1) assert.deepEqual({ ...w.chartState.x }, before, "pointer jitter cannot change the view");
            pointer("pointerup", dx, 0);
        }
        w.chartState.autoY = true;
        pointer("pointerdown", 0, 0);
        pointer("pointermove", 0, 30);
        assert.equal(w.chartState.autoY, false, "vertical dragging switches to manual Y");
        pointer("lostpointercapture", 0, 30);
        assert.equal(w.chartState.drag, null, "capture loss cannot leave a stuck drag");
        Object.defineProperty(page.document.getElementById("chartTimeline"), "clientWidth", { value: 800 });
        w.chartState.bounds = { min: 0, max: 8 * 3600 * 1000 };
        w.chartState.x = { min: w.chartState.bounds.max - 20000, max: w.chartState.bounds.max - 10000 };
        w.updateFollowFromView(true);
        assert.equal(w.chartState.follow, false, "plot gestures use viewport pixels rather than session duration");
        w.chartState.bounds = { min: 1000, max: 11000 };
        w.chartState.x = { min: 4000, max: 6000 };
        w.setWindowCustom();
        host.draw(200);
        assert.ok(
            page.document.getElementById("chartEmpty").classList.contains("hidden"),
            "clipped valid segments remain visible"
        );
        assert.ok(w.chartState.y.min < 2.2 && w.chartState.y.max > 3, "Y fits interpolated segment endpoints");
        w.chartState.x = { min: 1000, max: 1100 };
        const labels = [],
            ctx = w.ctx;
        w.ctx = new Proxy(ctx, {
            get(target, key) {
                return key === "fillText" ? (...args) => labels.push(String(args[0])) : target[key];
            }
        });
        host.draw(300);
        const ticks = labels.filter((label) => /^\d\d:\d\d\.\d{3}$/.test(label));
        assert.equal(new Set(ticks).size, 5, "subsecond ticks show distinct millisecond labels");
        page.assertHealthy();
    } finally {
        page.close();
    }
}

async function viewportArithmetic() {
    const viewport = require("../src/webview/liveWatch/viewport");
    function close(actual, expected, message) {
        assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: expected ${expected}, got ${actual}`);
    }

    const source = { min: 0, max: 100 };
    const anchored = viewport.zoom(source, 0.5, 25, 1);
    close(anchored.min, 12.5, "anchored zoom should preserve the anchor ratio");
    close(anchored.max, 62.5, "anchored zoom should preserve the anchor ratio");
    close((25 - anchored.min) / viewport.span(anchored), 0.25, "anchor should stay at the same screen position");

    const centered = viewport.zoomCentered({ min: -50, max: 50 }, 0.5, 1);
    close(centered.min, -25, "centered zoom should keep the Y center fixed");
    close(centered.max, 25, "centered zoom should keep the Y center fixed");

    assert.deepStrictEqual(
        viewport.panClamped({ min: 20, max: 60 }, 70, { min: 0, max: 100 }, 1),
        { min: 60, max: 100 },
        "panning past the right bound should preserve width"
    );
    assert.deepStrictEqual(
        viewport.clamp({ min: -30, max: 130 }, { min: 0, max: 100 }, 1),
        { min: 0, max: 100 },
        "an oversized range should collapse to all retained data"
    );

    const minimum = viewport.zoom({ min: 0, max: 100 }, 1e-20, 50, 2);
    close(viewport.span(minimum), 2, "zoom should respect the numerical minimum span");
    assert.ok(Number.isFinite(minimum.min) && Number.isFinite(minimum.max), "extreme zoom should remain finite");

    assert.deepStrictEqual(
        viewport.updateEndpoint({ min: 20, max: 80 }, "min", 95, { min: 0, max: 100 }, 5),
        { min: 75, max: 80 },
        "timeline endpoints must not cross"
    );
    assert.deepStrictEqual(
        viewport.updateEndpoint({ min: 20, max: 80 }, "max", 5, { min: 0, max: 100 }, 5),
        { min: 20, max: 25 },
        "timeline endpoints must not cross"
    );

    const percentages = viewport.toPercent({ min: 25, max: 75 }, { min: 0, max: 100 });
    close(percentages.left, 25, "timeline selection should map to the correct offset");
    close(percentages.width, 50, "timeline selection should map to the correct width");

    assert.strictEqual(viewport.isAtEnd({ min: 40, max: 99 }, { min: 0, max: 100 }, 1), true);
    assert.strictEqual(viewport.isAtEnd({ min: 40, max: 95 }, { min: 0, max: 100 }, 1), false);
    assert.deepStrictEqual(
        viewport.followEnd({ min: 60, max: 100 }, { min: 0, max: 100 }, { min: 10, max: 120 }, 1),
        { min: 80, max: 120 },
        "following should preserve width and attach the range to the newest sample"
    );

    console.log("Chart viewport tests passed");
}

async function fitAndUndo() {
    const clock = new FakeClock();
    const page = render(
        getLiveWatchContent({}, "en"),
        {},
        {
            clock,
            beforeParse(window) {
                window.performance.now = () => clock.now();
            }
        }
    );
    try {
        const w = page.window,
            doc = page.document,
            host = chartHistoryHost(page);
        const chart = w.chartState;
        page.send({ type: "watchList", items: [{ name: "a", address: 0x20000000, size: 4, type: "u32" }] });
        host.samples([
            { name: "a", value: 1, t: 1000 },
            { name: "a", value: 5, t: 2000 }
        ]);
        host.draw(100);
        const initialX = { ...chart.x };
        const fit = (mode, automatic) => {
            doc.getElementById("chartFitToggle").click();
            assert.equal(doc.getElementById("chartFitToggle").getAttribute("aria-expanded"), "true");
            assert.equal(doc.activeElement, doc.querySelector("#chartFitMenu button"));
            doc.querySelector(`#chartFitMenu [data-fit-mode=${mode}][data-automatic=${automatic}]`).click();
            host.draw(200);
            assert.equal(doc.activeElement.id, "chartFitToggle");
            assert.equal(chart.autoY, automatic);
            assert.equal(chart.fitMode, mode);
            assert.deepEqual({ ...chart.x }, initialX, "fitting Y preserves the time viewport");
        };
        for (const automatic of [false, true]) {
            fit("center", automatic);
            assert.ok(Math.abs(4 / w.VP.span(chart.y) - 0.4) < 1e-9, "centered data occupies 40% of height");
            assert.equal(doc.getElementById("chartViewStatus").textContent.includes("Y auto center"), false);
            assert.equal(doc.getElementById("chartViewStatus").textContent.includes("Y manual"), false);
            assert.equal(doc.getElementById("chartViewStatus").textContent.includes("Following latest"), false);
            fit("fill", automatic);
            assert.ok(Math.abs(w.VP.span(chart.y) - 4.64) < 1e-9, "filled fitting keeps 8% data padding on each side");
        }
        doc.getElementById("chart").dispatchEvent(
            new w.KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true })
        );
        host.draw(210);
        assert.equal(chart.fitMode, "center");
        assert.equal(chart.autoY, true);
        doc.getElementById("chartFitToggle").click();
        doc.activeElement.dispatchEvent(new w.KeyboardEvent("keydown", { key: "End", bubbles: true }));
        assert.equal(doc.activeElement, doc.querySelector("#chartFitMenu button:last-child"));
        doc.activeElement.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        assert.equal(doc.activeElement.id, "chartFitToggle");
        assert.equal(doc.getElementById("chartFitToggle").getAttribute("aria-expanded"), "false");

        const canvas = doc.getElementById("chart"),
            g = chart.geometry;
        const wheel = () =>
            canvas.dispatchEvent(
                new w.WheelEvent("wheel", {
                    clientX: g.padL + g.pw / 2,
                    clientY: g.padT + g.ph + 10,
                    deltaY: -100,
                    cancelable: true
                })
            );
        w.viewportController.reset();
        const before = { ...chart.x };
        wheel();
        wheel();
        assert.equal(chart.viewHistory.length, 1, "a wheel burst is one undo step");
        assert.equal(chart.autoY, true, "X-axis zoom preserves automatic Y");
        canvas.dispatchEvent(
            new w.KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true })
        );
        assert.deepEqual({ ...chart.x }, before);
        assert.equal(chart.viewHistory.length, 0);
        const oldWindow = doc.getElementById("timeWindow").value;
        const windowSelect = doc.getElementById("timeWindow");
        windowSelect.value = "10";
        windowSelect.dispatchEvent(new w.Event("change"));
        w.viewportController.undo();
        assert.equal(windowSelect.value, oldWindow, "undo restores the previous window preset");
        assert.equal(page.getState().timeWindow, oldWindow, "restored presets are also saved for reload");
        const oldRange = { ...chart.x };
        const from = doc.getElementById("chartFromRange");
        from.value = "300";
        from.dispatchEvent(new w.Event("input"));
        w.viewportController.undo();
        assert.deepEqual({ ...chart.x }, oldRange, "keyboard timeline selection is undoable");
        for (let i = 0; i < 25; i++) w.viewportController.fit(i % 2 ? "center" : "fill", true);
        assert.equal(chart.viewHistory.length, 20, "undo memory is bounded independently of session length");

        chart.autoY = false;
        chart.y = { min: -10, max: 10 };
        w.chartAction("gain", { name: "a", gain: -2 });
        host.draw(220);
        fit("center", false);
        assert.ok(
            Math.abs(chart.y.min + 16) < 1e-9 && Math.abs(chart.y.max - 4) < 1e-9,
            "fit uses displayed negative gain"
        );
        assert.equal(w.eval("state").latest.a, 5, "fitting never changes raw readings");
        const rawY = { ...chart.y };
        doc.getElementById("norm").click();
        host.draw(230);
        fit("fill", true);
        doc.getElementById("norm").click();
        host.draw(240);
        assert.deepEqual({ ...chart.y }, rawY, "raw and normalized Y modes stay independent");
        assert.equal(chart.autoY, false);
        assert.equal(chart.fitMode, "center");
        assert.equal(chart.viewHistory.length, 0, "mode changes discard coordinate-incompatible undo entries");

        w.chartAction("gain", { name: "a", gain: 1 });
        host.draw(250);
        w.viewportController.fit("fill", true);
        assert.equal(chart.autoY, true, "auto fit is enabled after refreshing gain statistics");
        chart.follow = false;
        host.samples([{ name: "a", value: 100, t: 3000 }]);
        await clock.advance(1100);
        host.draw(300);
        chart.x = { min: 2000, max: 3000 };
        host.draw(310);
        assert.ok(chart.y.max > 100, "a new committed spike expands auto Y immediately");
        host.samples([
            { name: "a", value: 4, t: 4000 },
            { name: "a", value: 5, t: 5000 }
        ]);
        await clock.advance(1100);
        host.draw(390);
        chart.x = { min: 4000, max: 5000 };
        host.draw(400);
        assert.ok(chart.y.max > 100, "auto Y holds before shrinking");
        host.draw(1500);
        assert.ok(w.VP.span(chart.y) < 2, "auto Y shrinks after a second of spare space");
        w.viewportController.fit("center", true);
        host.draw(1510);
        for (const [time, value] of [
            [6000, 100],
            [8000, 200],
            [10000, 300]
        ]) {
            host.samples([
                { name: "a", value, t: time },
                { name: "a", value: value + 1, t: time + 1000 }
            ]);
            chart.x = { min: time, max: time + 1000 };
            host.draw(1510 + time);
            assert.equal(chart.y.min + chart.y.max, 2 * value + 1, "auto center tracks a drifting curve immediately");
            assert.equal(w.VP.span(chart.y), 2.5, "shifting the curve does not accumulate vertical range");
        }
        w.freezeChart();
        host.pump();
        host.draw(1600);
        w.viewportController.fit("center", false);
        host.draw(1700);
        assert.equal(w.eval("state").frozen, true, "fit does not resume a frozen chart");
        const frozenSteps = chart.viewHistory.length;
        w.freezeChart();
        assert.equal(chart.viewHistory.length, frozenSteps, "inspecting an already frozen chart preserves view undo");
        w.chartAction("hideAll");
        host.draw(1800);
        const noDataY = { ...chart.y };
        assert.equal(doc.getElementById("chartFit").disabled, true);
        w.viewportController.fit("fill", true);
        host.draw(1900);
        assert.deepEqual({ ...chart.y }, noDataY, "no-data fits preserve the view");
        page.assertHealthy();
    } finally {
        page.close();
    }

    const viewport = require("../src/webview/liveWatch/viewport");
    assert.deepEqual(
        viewport.visibleRange(
            [
                { t: 0, v: 1 },
                { t: 5, v: null },
                { t: 10, v: 3 }
            ],
            { min: 3, max: 7 }
        ),
        { min: Infinity, max: -Infinity, count: 0 },
        "explicit gaps cannot become interpolated data"
    );
    const clipped = viewport.visibleRange(
        [
            { t: 0, v: 1 },
            { t: 10, v: 3 }
        ],
        { min: 3, max: 7 }
    );
    assert.ok(Math.abs(clipped.min - 1.6) < 1e-9 && Math.abs(clipped.max - 2.4) < 1e-9);
    assert.equal(clipped.count, 0, "segment endpoints are clipped without adding sample counts");
    scenario("viewport range summaries scan only edges and preserve gaps and duplicate times", () => {
        const points = Array.from({ length: 8192 }, (_, i) => ({
            t: i >> 1,
            v: i % 37 === 0 ? null : (i % 200) - 100
        }));
        const blocks = viewport.summarizeRanges(points);
        const range = { min: 31.5, max: 4000.5 };
        const expected = viewport.visibleRange(points, range);
        let reads = 0;
        const counted = new Proxy(points, {
            get(target, key) {
                if (/^\d+$/.test(String(key))) reads++;
                return target[key];
            }
        });
        assert.deepStrictEqual(viewport.visibleRange(counted, range, blocks), expected);
        assert.ok(reads <= 160, `${reads} point accesses include the binary searches and two partial blocks`);
        for (const range of [
            { min: 31, max: 31 },
            { min: 31.1, max: 31.9 },
            { min: 3000, max: 4001 }
        ])
            assert.deepStrictEqual(viewport.visibleRange(points, range, blocks), viewport.visibleRange(points, range));
    });
    const constant = viewport.fitY({ min: 5, max: 5 }, "center", { min: 4, max: 6 });
    assert.ok(viewport.validRange(constant), "constant values have a finite, nonzero fit range");
    const centered = { fitMode: "center", y: { min: -5, max: 5 } };
    const narrow = { min: 10, max: 14 };
    centered.y = viewport.stabilizeY(centered, narrow, 0);
    assert.deepEqual(centered.y, { min: 7, max: 17 }, "delaying contraction still centers the curve");
    assert.deepEqual(viewport.stabilizeY(centered, narrow, 1000), narrow);
    const wide = { min: 8, max: 28 };
    assert.deepEqual(viewport.stabilizeY(centered, wide, 1200), wide, "expanding keeps padding symmetric");
    const following = { fitMode: "fill", y: { min: -1, max: 1 } };
    const spike = { min: -20, max: 100 };
    following.y = viewport.followY(following, viewport.padRange(spike.min, spike.max), spike, 16);
    assert.ok(following.y.min <= spike.min && following.y.max >= spike.max, "a new live spike is visible immediately");
    assert.ok(following.yFitMotion.pending, "the padded scale continues to ease in");
}

async function fitButtonGestures() {
    const clock = new FakeClock();
    const page = render(
        getLiveWatchContent({}, "en"),
        {},
        {
            clock,
            beforeParse(window) {
                window.performance.now = () => clock.now();
            }
        }
    );
    try {
        const w = page.window,
            doc = page.document,
            host = chartHistoryHost(page),
            chart = w.chartState;
        page.send({ type: "watchList", items: [{ name: "a", address: 0x20000000, size: 4, type: "u32" }] });
        host.samples([
            { name: "a", value: 1, t: 1000 },
            { name: "a", value: 5, t: 2000 }
        ]);
        host.draw(clock.now());
        const main = doc.getElementById("chartFit"),
            toggle = doc.getElementById("chartFitToggle");
        const pointer = (type, button, extra = {}) => {
            const event = new w.MouseEvent(type, {
                button,
                clientX: 10,
                clientY: 10,
                bubbles: true,
                cancelable: true,
                ...extra
            });
            Object.assign(event, { pointerId: 7, ...(extra.pointerId == null ? {} : { pointerId: extra.pointerId }) });
            main.dispatchEvent(event);
            return event;
        };
        assert.equal(doc.getElementById("autoY"), null);
        assert.equal(main.parentNode.previousElementSibling.id, "chartTimeline");
        for (const [button, duration, mode, automatic] of [
            [0, 499, "center", false],
            [0, 500, "fill", false],
            [2, 499, "center", true],
            [2, 500, "fill", true]
        ]) {
            const before = chart.viewHistory.length;
            pointer("pointerdown", button);
            assert.equal(main.textContent, "Center", "a press previews the centered fit immediately");
            await clock.advance(duration);
            assert.equal(
                chart.viewHistory.length,
                before + (duration === 500 ? 1 : 0),
                "only the long-press threshold fires while held"
            );
            if (duration === 500) {
                assert.ok(main.classList.contains("held"));
                assert.equal(main.textContent, "Fill", "a sustained press previews full fit");
                await clock.advance(800);
                assert.equal(chart.viewHistory.length, before + 1, "a sustained hold fires once");
            }
            pointer("pointerup", button);
            main.dispatchEvent(new w.MouseEvent("click", { button, detail: 1, bubbles: true }));
            assert.equal(
                chart.viewHistory.length,
                before + 1,
                "release and compatibility clicks cannot repeat a gesture"
            );
            assert.equal(chart.fitMode, mode);
            assert.equal(chart.autoY, automatic);
            assert.equal(main.textContent, automatic ? (mode === "center" ? "Center" : "Fill") : "Free");
            assert.equal(chart.fitPress, null);
            assert.equal(main.classList.contains("holding"), false);
            host.draw(clock.now());
        }
        page.send({ type: "setLang", lang: "zh" });
        assert.equal(main.textContent, "全屏");
        pointer("pointerdown", 0);
        assert.equal(main.textContent, "居中");
        pointer("pointercancel", 0);
        assert.equal(main.textContent, "全屏");
        page.send({ type: "setLang", lang: "en" });
        const canvas = doc.getElementById("chart");
        canvas.dispatchEvent(
            new w.WheelEvent("wheel", {
                clientX: chart.geometry.padL - 2,
                clientY: chart.geometry.padT + chart.geometry.ph / 2,
                deltaY: -100,
                cancelable: true
            })
        );
        host.draw(clock.now());
        assert.equal(main.textContent, "Free", "manual Y zoom clears the automatic fit label");
        assert.equal(
            pointer("contextmenu", 2).defaultPrevented,
            true,
            "right fitting suppresses the native context menu"
        );
        assert.equal(pointer("auxclick", 2).defaultPrevented, true);
        for (const cancellation of ["pointercancel", "lostpointercapture", "pointermove", "blur", "visibilitychange"]) {
            const before = chart.viewHistory.length;
            pointer("pointerdown", 2);
            if (cancellation === "blur") w.dispatchEvent(new w.Event("blur"));
            else if (cancellation === "visibilitychange") {
                Object.defineProperty(doc, "hidden", { value: true, configurable: true });
                doc.dispatchEvent(new w.Event("visibilitychange"));
            } else pointer(cancellation, 2, { clientX: 30 });
            await clock.advance(600);
            pointer("pointerup", 2);
            assert.equal(chart.viewHistory.length, before, `${cancellation} cancels without fitting`);
            assert.equal(chart.fitPress, null);
            Object.defineProperty(doc, "hidden", { value: false, configurable: true });
        }
        const before = chart.viewHistory.length;
        pointer("pointerdown", 0);
        pointer("pointerup", 0, { pointerId: 8 });
        assert.equal(chart.viewHistory.length, before, "foreign pointers cannot release a press");
        pointer("pointercancel", 0);
        main.click();
        assert.equal(chart.fitMode, "center", "keyboard and assistive clicks perform a single centered fit");
        assert.equal(chart.autoY, false);
        const menu = doc.getElementById("chartFitMenu");
        Object.defineProperty(menu, "offsetHeight", { value: 150 });
        Object.defineProperty(menu, "offsetWidth", { value: 160 });
        toggle.getBoundingClientRect = () => ({ left: 570, right: 600, top: 350, bottom: 376, width: 30, height: 26 });
        main.dispatchEvent(new w.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
        assert.equal(toggle.getAttribute("aria-expanded"), "true");
        assert.equal(menu.style.top, "196px", "the menu opens above the timeline button");
        assert.equal(doc.activeElement, menu.querySelector("button"));
        const labels = ["lw.fitCenterOnce", "lw.fitFillOnce", "lw.fitCenterAuto", "lw.fitFillAuto"];
        for (const lang of ["zh", "en"]) {
            const messages = require("../src/i18n/" + lang);
            assert.equal(
                new Set(labels.map((key) => messages[key].length)).size,
                1,
                `${lang} options have equal character counts`
            );
            assert.ok(
                labels.every((key) => !messages[key].includes("40%")),
                "menu labels describe intent instead of percentages"
            );
        }
        doc.activeElement.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        pointer("pointerdown", 2);
        w.chartAction("hideAll");
        host.draw(clock.now());
        assert.equal(main.disabled, true);
        assert.equal(toggle.disabled, true);
        assert.equal(chart.fitPress, null, "losing data cancels a pending hold");
        await clock.advance(600);
        assert.equal(main.classList.contains("held"), false);
        page.assertHealthy();
    } finally {
        page.close();
    }
}

// Drag, overscan, overview, atomic follow, revision throttling and memoization
async function viewportRequests() {
    function scenario(run) {
        let now = 10000;
        const page = render(
            getLiveWatchContent({}, "en"),
            {},
            {
                beforeParse(w) {
                    w.performance.now = () => now;
                }
            }
        );
        const w = page.window;
        Object.defineProperties(page.document.getElementById("chart"), {
            clientWidth: { value: 800 },
            clientHeight: { value: 400 }
        });
        const items = [
            { name: "a", type: "f32", address: 0x20000000 },
            { name: "b", type: "f32", address: 0x20000004 }
        ];
        const store = new ChartHistoryStore();
        store.configure("p", items);
        function append(time) {
            store.append(
                "p",
                items.map((item, index) => ({ name: item.name, t: time, value: time + index })),
                time
            );
        }
        for (let time = 1000; time <= 101000; time += 100) append(time);
        function status() {
            page.send({ type: "chartHistoryStatus", ...store.status("p"), historyRevision: w.historyRevision });
        }
        page.send({ type: "watchList", items });
        status();
        w.syncTimeBounds();
        w.chartState.follow = false;
        w.chartState.x = { min: 41000, max: 51000 };
        const sent = [];
        function draw(elapsed = 80) {
            now += elapsed;
            w.eval("state").dirty = true;
            w.chartState.fastDirty = true;
            w.draw(now);
            const request = w.eval("state").remoteHistory.inFlight;
            if (request && !sent.includes(request)) {
                request.sentAt = w.eval("state").remoteHistory.lastRequest;
                sent.push(request);
            }
            return request;
        }
        function answer(request = w.eval("state").remoteHistory.inFlight, response) {
            assert.ok(request, "a request is in flight");
            const reply =
                response || store.viewport("p", request.names, request.range, request.width, request.snapshotId);
            page.send({
                type: "chartViewportResult",
                ...encodeViewport(reply).message,
                requestId: request.requestId,
                historyRevision: page.messages.find(
                    (m) => m.type === "chartViewport" && m.requestId === request.requestId
                ).historyRevision,
                snapshotId: request.snapshotId
            });
            return reply;
        }
        function settle() {
            for (let i = 0; i < 10; i++) {
                const request = draw();
                if (!request) return;
                answer(request);
            }
            assert.fail("viewport requests must settle with unchanged data");
        }
        function series() {
            return w.chartData(w.chartState.x, 800);
        }
        try {
            run({
                w,
                page,
                store,
                items,
                append,
                status,
                draw,
                answer,
                settle,
                series,
                sent,
                advance: (ms) => (now += ms)
            });
            page.assertHealthy();
        } finally {
            page.close();
        }
    }

    scenario(({ w, draw, answer, settle, sent }) => {
        w.chartState.x = { min: 11000, max: 21000 };
        w.chartState.drag = { region: "x" };
        let queued = null,
            accepted = 0;
        for (let frame = 0; frame < 60; frame++) {
            w.chartState.x = { min: 11000 + frame * 800, max: 21000 + frame * 800 };
            const request = draw(16);
            if (request && !queued) queued = { request, due: frame + 2 };
            if (queued && queued.due === frame) {
                const previous = w.eval("state").remoteHistory.view;
                answer(queued.request);
                if (queued.request.purpose === "detail") {
                    assert.notStrictEqual(
                        w.eval("state").remoteHistory.view,
                        previous,
                        "moving range does not discard a reply"
                    );
                    assert.strictEqual(w.eval("state").remoteHistory.view.range, queued.request.range);
                    accepted++;
                }
                queued = null;
            }
        }
        assert.ok(accepted >= 5, "detail replies are accepted throughout a continuous drag");
        if (queued) answer(queued.request);
        w.chartState.drag = null;
        settle();
        const { view } = w.eval("state").remoteHistory;
        assert.ok(view.range.min <= w.chartState.x.min && view.range.max >= w.chartState.x.max);
        assert.ok(
            view.series.every((part) => part.arr[0].t <= w.chartState.x.min && part.arr.at(-1).t >= w.chartState.x.max)
        );
        for (let i = 1; i < sent.length; i++) {
            assert.ok(sent[i].requestId > sent[i - 1].requestId);
            assert.ok(sent[i].sentAt - sent[i - 1].sentAt >= 80, "dispatches are at least 80 ms apart");
        }
    });

    scenario(({ w, settle, draw, series, sent }) => {
        settle();
        const before = sent.filter((r) => r.purpose === "detail").length;
        assert.deepStrictEqual({ ...w.eval("state").remoteHistory.view.range }, { min: 31000, max: 61000 });
        assert.strictEqual(w.eval("state").remoteHistory.view.width, 2400);
        w.chartState.x = { min: 49000, max: 59000 };
        draw();
        assert.strictEqual(sent.filter((r) => r.purpose === "detail").length, before, "small pans reuse overscan");
        for (const name of ["a", "b"]) {
            const points = series()
                .filter((part) => part.item.name === name)
                .flatMap((part) => part.arr);
            assert.ok(points.some((p) => p.t <= 49000) && points.some((p) => p.t >= 59000));
        }
    });

    scenario(({ w, draw, answer, settle, series }) => {
        settle();
        const oldView = w.eval("state").remoteHistory.view;
        w.chartState.x = { min: 43500, max: 48500 };
        const zoom = draw();
        assert.strictEqual(zoom.purpose, "detail");
        assert.ok(
            (zoom.range.max - zoom.range.min) / zoom.width < (oldView.range.max - oldView.range.min) / oldView.width
        );
        answer(zoom);
        w.chartState.x = { min: 1000, max: 101000 };
        const out = draw();
        assert.strictEqual(out.purpose, "detail");
        const current = w.eval("state").remoteHistory.view,
            detail = current.series[0].arr,
            composed = series();
        assert.ok(
            composed.some((part) => part.arr === detail),
            "detail arrays remain intact inside the fetched range"
        );
        assert.ok(composed.some((part) => part.arr.some((p) => p.t < current.range.min)));
        assert.ok(composed.some((part) => part.arr.some((p) => p.t > current.range.max)));
        assert.ok(
            composed
                .filter((part) => !current.series.some((s) => s.arr === part.arr))
                .every((part) => !("visibleCount" in part))
        );
        answer(out);
        settle();
    });

    scenario(({ w, draw, answer, series, store }) => {
        const detail = draw();
        answer(detail);
        const overview = draw();
        assert.strictEqual(overview.purpose, "overview");
        assert.deepStrictEqual({ ...overview.range }, { ...store.status("p").bounds });
        assert.strictEqual(overview.width, 800);
        w.chartState.x = { min: 71000, max: 81000 };
        draw(0);
        answer(overview);
        assert.strictEqual(
            w.eval("state").remoteHistory.overview.range,
            overview.range,
            "overview acceptance ignores view movement"
        );
        const parts = series().filter((part) => part.item.name === "a" && !("visibleCount" in part)),
            range = w.eval("state").remoteHistory.view.range,
            source = w.eval("state").remoteHistory.overview.series.find((s) => s.name === "a").arr,
            left = parts.find((part) => part.arr[0].t < range.min),
            right = parts.find((part) => part.arr.at(-1).t > range.max);
        const ends = w.eval("state").remoteHistory.view.series.filter((part) => part.name === "a");
        // The coarse line ends exactly on the detail curve's end points; no coarse point is drawn inside its range,
        // so the visible ends of the curve cannot jump when the overview or detail range changes.
        assert.strictEqual(left.arr.at(-1), ends[0].arr[0], "the left underlay joins the detail start");
        assert.strictEqual(right.arr[0], ends.at(-1).arr.at(-1), "the right underlay joins the detail end");
        for (const part of [left, right])
            for (const point of part.arr)
                if (point !== ends[0].arr[0] && point !== ends.at(-1).arr.at(-1)) {
                    assert.ok(source.includes(point));
                    assert.ok(point.t < ends[0].arr[0].t || point.t > ends.at(-1).arr.at(-1).t);
                }
    });

    scenario(({ w, draw, answer, advance }) => {
        const first = draw();
        advance(1101);
        w.chartState.x = { min: 71000, max: 81000 };
        draw(0);
        assert.ok(w.eval("state").remoteHistory.pending, "new detail waits behind the in-flight request");
        answer(first);
        assert.strictEqual(
            w.eval("state").remoteHistory.inFlight.purpose,
            "overview",
            "overdue overview precedes pending detail"
        );
        answer();
        assert.strictEqual(draw().purpose, "detail", "latest detail follows overview");
    });

    scenario(({ w, draw, answer, settle, append, status, series, advance }) => {
        w.chartState.follow = true;
        w.applyWindowPreset("10");
        const first = draw();
        assert.strictEqual(first.range.min, w.chartState.x.min);
        assert.strictEqual(first.range.max, w.chartState.x.max + 5000);
        answer(first);
        settle();
        const before = w.chartState.x.max;
        append(101100);
        status();
        const request = draw();
        assert.strictEqual(w.chartState.x.max, before, "status cannot advance follow ahead of detail data");
        assert.strictEqual(w.eval("state").remoteHistory.liveStatus.bounds.max, 101100);
        assert.strictEqual(
            request.revision,
            w.eval("state").remoteHistory.liveStatus.revision,
            "requests use latest live revision"
        );
        append(101200);
        const reply = answer(request);
        draw(0);
        assert.strictEqual(w.chartState.x.max, reply.bounds.max);
        for (const name of ["a", "b"]) {
            assert.strictEqual(
                Math.max(
                    ...series()
                        .filter((s) => s.item.name === name)
                        .flatMap((s) => s.arr.map((p) => p.t))
                ),
                reply.bounds.max
            );
            const points = w.chartState.curveGeometry.value
                    .filter((s) => s.name === name)
                    .flatMap((s) => s.raw.map((_, i) => w.Inspection.pointAt(s, i))),
                last = points.reduce((a, b) => (a.raw.t > b.raw.t ? a : b)),
                geometry = w.chartState.geometry;
            assert.strictEqual(last.raw.t, reply.bounds.max);
            assert.strictEqual(last.x, geometry.padL + geometry.pw, "drawn curve reaches the follow right edge");
        }
        advance(1001);
        append(101300);
        status();
        draw(0);
        assert.strictEqual(w.chartState.x.max, 101300, "stalled detail falls back to current status after one second");
    });

    scenario(({ w, draw, answer, settle, append, status, sent }) => {
        settle();
        const receivedAt = w.eval("state").remoteHistory.view.receivedAt,
            count = sent.filter((r) => r.purpose === "detail").length;
        for (let i = 1; i <= 10; i++) {
            append(101000 + i * 100);
            status();
            draw(80);
        }
        assert.strictEqual(
            sent.filter((r) => r.purpose === "detail").length,
            count,
            "past views ignore subsecond revisions"
        );
        assert.strictEqual(w.eval("state").remoteHistory.view.receivedAt, receivedAt);
        const request = draw(200);
        assert.strictEqual(request.purpose, "detail");
        answer(request);
        assert.strictEqual(sent.filter((r) => r.purpose === "detail").length, count + 1);
    });

    scenario(({ w, draw, answer, settle, append, status, sent }) => {
        settle();
        w.chartState.follow = true;
        w.applyWindowPreset("10");
        for (let i = 1; i <= 40; i++) {
            append(101000 + i * 80);
            status();
            const request = draw();
            if (request) answer(request);
        }
        const overviews = sent.filter((r) => r.purpose === "overview");
        assert.ok(overviews.length >= 2, "overview refresh cannot starve behind continuous live detail");
        for (let i = 1; i < overviews.length; i++) {
            assert.ok(
                overviews[i].sentAt - overviews[i - 1].sentAt >= 1000,
                "live overview refreshes at most once per second"
            );
        }
    });

    scenario(({ w, draw, answer, settle, append, status, advance }) => {
        settle();
        w.chartState.follow = true;
        w.applyWindowPreset("10");
        answer(draw(80));
        advance(1001);
        append(102200);
        status();
        answer(draw(0));
        advance(1001);
        append(102300);
        status();
        const overviewReq = draw(0);
        assert.strictEqual(overviewReq.purpose, "overview");
        answer(overviewReq);
        const detailReq = draw(0);
        assert.strictEqual(detailReq.purpose, "detail", "live overview does not cool down an overdue detail");
        answer(detailReq);
    });

    scenario(({ w, settle, draw }) => {
        settle();
        const original = w.EmberProbeChart.paint,
            arrays = [];
        w.EmberProbeChart.paint = (options) => {
            arrays.push(options.series);
            return original(options);
        };
        draw(0);
        w.chartState.pointer = { x: 200, y: 150 };
        draw(0);
        assert.strictEqual(arrays[0], arrays[1], "hover redraws reuse the composed series array");
    });

    for (const change of [
        (w) => (w.eval("state").watch[0].type = "u32"),
        (w) => w.eval("state").watch[0].address++,
        (w) => (w.eval("state").watch[0].bitOffset = 1),
        (w) => (w.eval("state").watch[0].bitSize = 2),
        (w) => (w.eval("state").hidden.a = true),
        (w) => (w.eval("state").remoteHistory.snapshotId = "another-snapshot"),
        (w) => w.historyRevision++,
        (w) => w.clearHistory()
    ]) {
        scenario(({ w, draw, answer, store }) => {
            const request = draw(),
                response = store.viewport("p", request.names, request.range, request.width);
            change(w);
            // Deliberately deliver before another draw: acceptance must check the actual current configuration.
            answer(request, response);
            assert.strictEqual(
                w.eval("state").remoteHistory.view,
                null,
                "changed configurations reject delayed detail replies"
            );
        });
        scenario(({ w, draw, answer, store }) => {
            answer(draw());
            const request = draw(),
                response = store.viewport("p", request.names, request.range, request.width);
            assert.strictEqual(request.purpose, "overview");
            change(w);
            answer(request, response);
            assert.strictEqual(
                w.eval("state").remoteHistory.overview,
                null,
                "changed configurations reject delayed overview replies"
            );
        });
    }

    scenario(({ w, settle, series, draw }) => {
        settle();
        w.eval("state").hidden.a = w.eval("state").hidden.b = true;
        assert.strictEqual(series().length, 0);
        assert.strictEqual(w.eval("state").remoteHistory.view, null);
        assert.strictEqual(w.eval("state").remoteHistory.overview, null);
        assert.strictEqual(draw(), null, "empty visible names need no request");
        assert.strictEqual(w.historyLoading.hidden, true);
    });

    scenario(({ w, settle, append, status, draw, advance }) => {
        settle();
        const history = w.eval("state").remoteHistory;
        append(101100);
        status();
        assert.strictEqual(draw(0), null, "a stationary viewport waits for its next revision refresh");
        assert.ok(history.refreshAt > w.performance.now());
        const originalPaint = w.EmberProbeChart.paint;
        let paints = 0;
        w.EmberProbeChart.paint = (options) => {
            paints++;
            originalPaint(options);
        };
        const now = advance(history.refreshAt - w.performance.now());
        w.draw(now);
        assert.strictEqual(
            history.inFlight.purpose,
            "detail",
            "the refresh deadline dispatches even while the canvas is idle"
        );
        assert.strictEqual(paints, 0);
    });

    scenario(({ w, draw, answer, settle, append, status, advance }) => {
        w.chartState.follow = true;
        w.applyWindowPreset("10");
        answer(draw());
        settle();
        advance(1001);
        append(101100);
        status();
        answer(draw(0));
        w.draw(w.performance.now());
        const history = w.eval("state").remoteHistory;
        const composed = history.composed.series;
        const geometry = w.chartState.curveGeometry;
        const overviewReq = draw(80);
        assert.strictEqual(overviewReq.purpose, "overview");
        w.eval("state").dirty = false;
        answer(overviewReq);
        assert.strictEqual(w.eval("state").dirty, false, "live overview inside view range skips dirtying");
        w.draw(w.performance.now());
        assert.strictEqual(w.eval("state").remoteHistory.composed.series, composed);
        assert.strictEqual(w.chartState.curveGeometry, geometry);
        w.chartState.follow = false;
        w.chartState.x = { min: 1000, max: 11000 };
        w.eval("state").dirty = true;
        w.chartState.fastDirty = true;
        w.draw(w.performance.now());
        assert.notStrictEqual(
            w.eval("state").remoteHistory.composed.series,
            composed,
            "panning outside view composes overview"
        );
    });

    scenario(({ w, draw, answer, settle, append, status, advance }) => {
        w.chartState.follow = true;
        w.applyWindowPreset("0");
        answer(draw());
        settle();
        const originalPaint = w.EmberProbeChart.paint;
        let paints = 0;
        w.EmberProbeChart.paint = (options) => {
            paints++;
            originalPaint(options);
        };
        const history = w.eval("state").remoteHistory;
        append(101100);
        status();
        const detail = draw(80);
        assert.strictEqual(detail.purpose, "detail");
        const before = paints;
        w.eval("state").dirty = true;
        w.chartState.fastDirty = false;
        advance(20);
        history.refreshAt = w.performance.now();
        w.draw(w.performance.now());
        assert.strictEqual(paints, before, "throttled draw still skips paint");
        assert.ok(history.pending || history.inFlight, "throttled draw still dispatches due viewport requests");
        answer(detail);
        assert.strictEqual(w.chartState.fastDirty, true, "detail reply sets fastDirty for immediate paint");
        w.draw(advance(16));
        assert.strictEqual(paints, before + 1, "detail reply paints without waiting an extra 80 ms");
    });

    scenario(({ w, draw, answer, series, settle }) => {
        settle();
        w.eval("state").remoteHistory.view = null;
        const overview = w.eval("state").remoteHistory.overview;
        assert.ok(series().length);
        assert.ok(series().every((part) => overview.series.some((source) => source.arr === part.arr)));
        assert.ok(
            series().every((part) => !("visibleCount" in part)),
            "overview alone has no detail counts"
        );
        answer(draw());
    });

    scenario(({ w }) => {
        w.requestChartViewport(w.chartState.x, 4000);
        const request = w.eval("state").remoteHistory.inFlight;
        assert.strictEqual(request.width, 8192);
        assert.ok(request.range.min > w.chartState.x.min - 10000, "overscan shrinks at the column limit");
        assert.strictEqual(w.chartState.x.min - request.range.min, request.range.max - w.chartState.x.max);
        assert.ok((request.range.max - request.range.min) / request.width <= 10000 / 4000);
    });

    scenario(({ w }) => {
        w.chartState.x = { min: 1000, max: 11000 };
        w.requestChartViewport(w.chartState.x, 4000);
        const request = w.eval("state").remoteHistory.inFlight;
        assert.deepStrictEqual({ ...request.range }, { min: 1000, max: 21000 });
        assert.strictEqual(request.width, 8000, "clipping to bounds precedes the overscan column cap");
    });

    scenario(({ w, draw }) => {
        w.clearHistory(false);
        w.freezeChart();
        draw();
        assert.strictEqual(w.historyLoading.hidden, false, "freezing shows loading even before bounds are available");
    });

    scenario(({ w, draw, answer, settle, page, store, append, status, advance, series }) => {
        settle();
        w.freezeChart();
        assert.strictEqual(w.eval("state").dirty, true, "starting a freeze schedules its loading indicator");
        const operation = w.eval("state").remoteHistory.operation;
        const liveView = w.eval("state").remoteHistory.view;
        page.send({ type: "chartFreezeResult", ...store.freeze("p"), requestId: operation, historyRevision: 0 });
        assert.strictEqual(
            w.eval("state").remoteHistory.view,
            liveView,
            "freezing keeps the drawn view until the snapshot reply"
        );
        assert.ok(series().length > 0, "curves stay visible while the snapshot view loads");
        settle();
        assert.notStrictEqual(w.eval("state").remoteHistory.view, liveView);
        const snapshot = w.eval("state").remoteHistory.status,
            view = w.eval("state").remoteHistory.view;
        append(102000);
        status();
        advance(2000);
        assert.strictEqual(draw(), null, "frozen data never refreshes for live revisions");
        assert.strictEqual(w.eval("state").remoteHistory.status, snapshot);
        assert.strictEqual(w.eval("state").remoteHistory.view, view);
        w.resumeChart();
        assert.strictEqual(
            w.eval("state").remoteHistory.view,
            view,
            "resuming keeps the frozen view until live data arrives"
        );
        assert.ok(series().length > 0);
        const request = draw();
        w.clearHistory();
        answer(request);
        assert.strictEqual(w.eval("state").remoteHistory.view, null);
        assert.strictEqual(w.eval("state").remoteHistory.pending, null);
        assert.strictEqual(w.eval("state").remoteHistory.inFlight, null);
        page.send({ type: "samplingHistoryCleared", historyRevision: w.historyRevision });
        page.send({ type: "chartHistoryReady", historyRevision: w.historyRevision });
        assert.strictEqual(w.eval("state").remoteHistory.status, null);
    });

    console.log("Chart drag, overscan, overview, atomic follow, revision throttling and memoization tests passed");

    for (const [span, width] of [
        [8000, 800],
        [1800000, 800],
        [1800000, 16000]
    ]) {
        scenario(({ w, settle, advance }) => {
            settle();
            w.chartState.follow = true;
            w.chartState.startPinned = span === 1800000;
            w.chartState.x = { min: 1000, max: 1000 + span };
            const bounds = { ...w.chartState.x };
            w.eval("state").remoteHistory.liveStatus = w.eval("state").remoteHistory.status = { revision: 2, bounds };
            w.eval("state").remoteHistory.view = {
                ...w.eval("state").remoteHistory.view,
                range: { ...bounds },
                width: Math.min(8192, width),
                revision: 1,
                receivedAt: w.performance.now()
            };
            w.eval("state").remoteHistory.overview = { ...w.eval("state").remoteHistory.overview, revision: 2 };
            const interval = Math.max(40, span / width);
            advance(interval - 1);
            w.requestChartViewport(w.chartState.x, width);
            assert.strictEqual(
                w.eval("state").remoteHistory.inFlight,
                null,
                "revision-only follow refresh waits for a pixel column"
            );
            advance(1);
            w.requestChartViewport(w.chartState.x, width);
            assert.strictEqual(w.eval("state").remoteHistory.inFlight.purpose, "detail");
            assert.strictEqual(
                w.eval("state").remoteHistory.lastRequest - w.eval("state").remoteHistory.view.receivedAt,
                interval
            );
        });
    }

    scenario(({ w, draw, answer, settle, page, advance }) => {
        settle();
        // A failed detail request for an unchanged key is not repeated on every frame.
        w.chartState.x = { min: 61000, max: 71000 };
        const failing = draw();
        assert.strictEqual(failing.purpose, "detail");
        answer(failing, { error: "Too many discontinuities", series: [] });
        const before = page.messages.filter((m) => m.type === "chartViewport").length;
        for (let i = 0; i < 5; i++) draw();
        assert.strictEqual(page.messages.filter((m) => m.type === "chartViewport").length, before);
        // Moving the view changes the key and retries.
        advance(10);
        w.chartState.x = { min: 81000, max: 91000 };
        assert.ok(draw(), "a new viewport retries after a failure");
    });

    scenario(({ w, settle, series, items }) => {
        settle();
        assert.ok(series().some((part) => part.item.name === "b"));
        // Hiding a curve keeps the other curve drawn from the previous reply until the new one arrives.
        w.eval("state").hidden.b = true;
        const shown = series();
        assert.ok(shown.length > 0 && shown.every((part) => part.item.name === "a"));
        w.eval("state").hidden.b = false;
        // A changed identity hides stale data for that curve only.
        const index = w.eval("state").watch.findIndex((item) => item.name === "a");
        w.eval("state").watch[index] = { ...w.eval("state").watch[index], type: "u32" };
        const changed = series();
        assert.ok(changed.every((part) => part.item.name === "b"));
        assert.ok(changed.length > 0);
        void items;
    });
}

// Remote viewports, silent history, stale replies, freeze, clear races and raw export
async function remoteHistory() {
    const page = render(getLiveWatchContent({ frequencyHz: 200 }, "en"));
    try {
        const w = page.window,
            canvas = page.document.getElementById("chart");
        Object.defineProperty(canvas, "clientWidth", { value: 800 });
        Object.defineProperty(canvas, "clientHeight", { value: 400 });
        const items = [
            { name: "a", type: "f32" },
            { name: "b", type: "f32" }
        ];
        const store = new ChartHistoryStore();
        store.configure("p", items);
        for (let i = 0; i <= 10000; i++)
            store.append(
                "p",
                items.map((item) => ({ name: item.name, value: i, t: 1000 + i * 5 })),
                1000 + i * 5
            );
        page.send({ type: "watchList", items });
        w.eval("state").hidden.b = true;
        page.send({ type: "chartValues", samples: [{ name: "b", value: 10000, t: 51000 }] });
        assert.strictEqual(w.eval("state").latest.b, 10000);
        page.send({ type: "chartHistoryStatus", ...store.status("p"), historyRevision: 0 });
        function request() {
            w.eval("state").remoteHistory.lastRequest = -Infinity;
            w.eval("state").dirty = true;
            w.draw(100000);
            return page.messages.filter((message) => message.type === "chartViewport").at(-1);
        }
        function answer(r) {
            page.send({
                type: "chartViewportResult",
                ...encodeViewport(store.viewport("p", r.names, r.range, r.width, r.snapshotId)).message,
                requestId: r.requestId,
                historyRevision: r.historyRevision,
                snapshotId: r.snapshotId
            });
        }
        const first = request();
        assert.deepStrictEqual(first.names, ["a"]);
        w.toggleCurve("b");
        const viewport = JSON.stringify(w.chartState.x);
        request();
        assert.ok(w.eval("state").remoteHistory.pending, "one latest pending request replaces intermediate views");
        answer(first);
        assert.strictEqual(w.eval("state").remoteHistory.view, null, "outdated visibility reply cannot restore curves");
        const second = page.messages.filter((message) => message.type === "chartViewport").at(-1);
        assert.deepStrictEqual(second.names, ["a", "b"]);
        answer(second);
        assert.strictEqual(JSON.stringify(w.chartState.x), viewport);
        assert.ok(w.eval("state").remoteHistory.view.series.find((s) => s.name === "b").visibleCount > 5000);
        w.freezeChart();
        const freezeRequest = page.messages.at(-1);
        page.send({
            type: "chartFreezeResult",
            ...store.freeze("p"),
            requestId: freezeRequest.requestId,
            historyRevision: 0
        });
        assert.strictEqual(w.eval("state").frozen, true);
        const bounds = JSON.stringify(w.retainedTimeBounds());
        store.append("p", [{ name: "a", value: 4, t: 100000 }], 100000);
        page.send({ type: "chartHistoryStatus", ...store.status("p"), historyRevision: 0 });
        assert.strictEqual(JSON.stringify(w.retainedTimeBounds()), bounds);
        w.eval("exportDialog").open();
        const exportInfo = page.messages.at(-1);
        page.send({
            type: "samplingArchiveInfo",
            openExport: true,
            variables: ["a", "b"],
            firstTimestampMs: 1000,
            lastTimestampMs: 100000,
            historyRevision: 0
        });
        w.eval("exportDialog").apply();
        const exported = page.messages.at(-1);
        assert.strictEqual(exportInfo.type, "samplingArchiveInfo");
        assert.deepStrictEqual(exported.names, ["a", "b"]);
        w.resumeChart();
        const stale = request();
        w.clearHistory();
        answer(stale);
        assert.strictEqual(w.eval("state").remoteHistory.view, null);
        page.send({ type: "chartHistoryStatus", ...store.status("p"), historyRevision: 0 });
        assert.strictEqual(w.retainedTimeBounds(), null);
        page.send({ type: "samplingHistoryCleared", historyRevision: 1 });
        page.assertHealthy();
    } finally {
        page.close();
    }

    for (const follow of [false, true]) {
        const delayed = render(getLiveWatchContent({}, "en"));
        try {
            const w = delayed.window;
            Object.defineProperties(delayed.document.getElementById("chart"), {
                clientWidth: { value: 800 },
                clientHeight: { value: 400 }
            });
            const store = new ChartHistoryStore();
            const items = [{ name: "value", type: "u32", address: 0x20000000 }];
            store.configure("p", items);
            store.append(
                "p",
                [
                    { name: "value", value: 1, t: 1000 },
                    { name: "value", value: 2, t: 50000 }
                ],
                50000
            );
            delayed.send({ type: "watchList", items });
            delayed.send({ type: "chartHistoryStatus", ...store.status("p"), historyRevision: 0 });
            // Choose either a pinned viewport or the default automatic follow window.
            w.syncTimeBounds();
            w.chartState.follow = follow;
            w.draw(1000);
            for (let cycle = 0; cycle < 5; cycle++) {
                if (w.eval("state").remoteHistory.view) w.eval("state").remoteHistory.view.receivedAt = -Infinity;
                w.eval("state").remoteHistory.lastRequest = -Infinity;
                w.eval("state").dirty = true;
                w.draw(2000 + cycle * 200);
                const request = delayed.messages.filter((message) => message.type === "chartViewport").at(-1);
                const purpose = w.eval("state").remoteHistory.inFlight.purpose;
                const response = store.viewport("p", request.names, request.range, request.width);
                store.append("p", [{ name: "value", value: cycle + 3, t: 51000 + cycle * 1000 }], 51000 + cycle * 1000);
                delayed.send({ type: "chartHistoryStatus", ...store.status("p"), historyRevision: 0 });
                w.draw(2100 + cycle * 200);
                assert.strictEqual(w.eval("state").remoteHistory.inFlight.requestId, request.requestId);
                delayed.send({
                    type: "chartViewportResult",
                    ...response,
                    requestId: request.requestId,
                    historyRevision: 0
                });
                const accepted = w.eval("state").remoteHistory[purpose === "overview" ? "overview" : "view"];
                assert.strictEqual(accepted.revision, response.revision, "continuous sampling accepts a valid reply");
                assert.ok(accepted.series.length > 0);
            }
            delayed.assertHealthy();
        } finally {
            delayed.close();
        }
    }

    for (const [index, change] of [
        (w) => {
            w.chartState.x = { min: 1200, max: 1800 };
        },
        (w) => {
            w.eval("state").watch[0].type = "f32";
        },
        (w) => {
            w.eval("state").watch[0].address++;
        },
        (w) => {
            w.eval("state").hidden.value = true;
        }
    ].entries()) {
        const changed = render(getLiveWatchContent({}, "en"));
        try {
            const w = changed.window;
            Object.defineProperties(changed.document.getElementById("chart"), {
                clientWidth: { value: 800 },
                clientHeight: { value: 400 }
            });
            changed.send({ type: "watchList", items: [{ name: "value", type: "u32", address: 0x20000000 }] });
            changed.send({
                type: "chartHistoryStatus",
                revision: 1,
                bounds: { min: 1000, max: 2000 },
                historyRevision: 0
            });
            w.syncTimeBounds();
            w.chartState.follow = false;
            w.draw(1000);
            const request = changed.messages.filter((message) => message.type === "chartViewport").at(-1);
            change(w);
            w.eval("state").dirty = true;
            w.draw(1100);
            changed.send({
                type: "chartViewportResult",
                requestId: request.requestId,
                historyRevision: 0,
                revision: 1,
                bounds: { min: 1000, max: 2000 },
                series: [{ name: "value", arr: [{ t: 1500, v: 7 }] }]
            });
            if (index === 0) {
                assert.ok(
                    w.eval("state").remoteHistory.view.series.length,
                    "range changes accept and translate a delayed reply"
                );
                assert.strictEqual(w.chartState.x.min, 1200);
                assert.strictEqual(w.chartState.x.max, 1800);
                w.eval("state").dirty = true;
                w.draw(1200);
                const point = w.Inspection.pointAt(w.chartState.curveGeometry.value[0], 0),
                    geometry = w.chartState.geometry;
                assert.strictEqual(point.raw.t, 1500);
                assert.ok(
                    Math.abs(point.x - geometry.padL - geometry.pw / 2) < 1e-9,
                    "reply is translated to the new viewport"
                );
            } else
                assert.strictEqual(
                    w.eval("state").remoteHistory.view,
                    null,
                    "configuration changes invalidate a delayed reply"
                );
        } finally {
            changed.close();
        }
    }

    const reloaded = render(getLiveWatchContent({}, "en"));
    try {
        const w = reloaded.window;
        reloaded.send({ type: "chartHistoryReady", historyRevision: 4 });
        assert.strictEqual(w.historyRevision, 4);
        assert.strictEqual(
            reloaded.messages.at(-1).historyRevision,
            4,
            "archive requests use the synchronized host generation"
        );
        reloaded.send({
            type: "chartHistoryStatus",
            revision: 2,
            historyRevision: 4,
            bounds: { min: 1000, max: 2000 }
        });
        assert.ok(w.retainedTimeBounds(), "retained history is visible after reloading a previously cleared panel");
        reloaded.send({ type: "chartHistoryStatus", revision: 1, historyRevision: 3, bounds: null });
        assert.ok(w.retainedTimeBounds(), "old generations remain invalid after ready");
        w.clearHistory();
        reloaded.send({ type: "chartHistoryReady", historyRevision: 4 });
        assert.strictEqual(w.historyRevision, 5, "a delayed handshake cannot undo a pending clear");
        assert.strictEqual(w.historyClearPending, true);
        reloaded.send({ type: "samplingHistoryCleared", historyRevision: 5 });
        reloaded.send({ type: "chartHistoryReady", historyRevision: -1 });
        assert.strictEqual(w.historyRevision, 5, "invalid handshake generations are rejected");
        reloaded.assertHealthy();
    } finally {
        reloaded.close();
    }

    const hiddenPage = render(getLiveWatchContent({}, "en"));
    try {
        const w = hiddenPage.window;
        Object.defineProperties(hiddenPage.document.getElementById("chart"), {
            clientWidth: { value: 800 },
            clientHeight: { value: 400 }
        });
        hiddenPage.send({ type: "watchList", items: [{ name: "value", type: "u32", address: 0x20000000 }] });
        w.eval("state").hidden.value = true;
        hiddenPage.send({ type: "liveStatus", running: true, actualHz: 0 });
        for (let cycle = 0; cycle < 5; cycle++) {
            hiddenPage.send({
                type: "chartValues",
                actualHz: 30.3,
                samples: [{ name: "value", value: cycle, t: 1000 + cycle * 33 }]
            });
            hiddenPage.send({
                type: "chartHistoryStatus",
                revision: cycle + 1,
                historyRevision: 0,
                bounds: { min: 1000, max: 1100 + cycle * 33 }
            });
            w.eval("state").remoteHistory.lastRequest = -Infinity;
            w.draw(1000 + cycle * 200);
            assert.ok(
                hiddenPage.document.getElementById("chartEmpty").textContent.includes("All curves are hidden"),
                "a hidden chart must not switch to history loading on new samples"
            );
            assert.ok(
                hiddenPage.document.querySelector("#chartEmpty button"),
                "the show-all action stays visible while sampling"
            );
            assert.strictEqual(w.historyLoading.hidden, true);
            assert.strictEqual(hiddenPage.document.getElementById("rate").textContent, "0.0kb/s | 30.3Hz");
        }
        assert.strictEqual(
            hiddenPage.messages.filter((message) => message.type === "chartViewport").length,
            0,
            "all-hidden charts need no viewport transfer"
        );
        assert.strictEqual(w.eval("state").latest.value, 4, "hidden values still receive samples");
        w.toggleCurve("value");
        w.eval("state").remoteHistory.lastRequest = -Infinity;
        w.draw(2100);
        assert.deepStrictEqual(hiddenPage.messages.at(-1).names, ["value"], "showing a curve resumes history requests");
        assert.strictEqual(hiddenPage.document.getElementById("chartEmpty").textContent, "Loading recorded history…");
        const request = hiddenPage.messages.at(-1);
        hiddenPage.send({
            type: "chartViewportResult",
            requestId: request.requestId,
            historyRevision: 0,
            revision: 5,
            bounds: { min: 1000, max: 1232 },
            series: [
                { name: "value", arr: Array.from({ length: 5 }, (_, value) => ({ t: 1000 + value * 33, v: value })) }
            ]
        });
        w.draw(2300);
        assert.strictEqual(
            w.chartData(w.chartState.x, 800)[0].arr.length,
            5,
            "showing a curve restores hidden-period history"
        );
        assert.strictEqual(w.historyLoading.hidden, true);
        hiddenPage.assertHealthy();
    } finally {
        hiddenPage.close();
    }

    const compositePage = render(getLiveWatchContent({}, "en"));
    try {
        const w = compositePage.window;
        Object.defineProperties(compositePage.document.getElementById("chart"), {
            clientWidth: { value: 800 },
            clientHeight: { value: 400 }
        });
        compositePage.send({
            type: "watchList",
            items: [{ name: "sensor", isComposite: true, compositeLayout: { kind: "struct", members: [] } }]
        });
        compositePage.send({ type: "liveStatus", running: true, actualHz: 0 });
        for (let cycle = 0; cycle < 5; cycle++) {
            compositePage.send({
                type: "liveCompositeSample",
                actualHz: 30.3,
                samples: [{ name: "sensor", tree: { kind: "struct", members: [] }, t: 1000 + cycle * 33 }]
            });
            compositePage.send({
                type: "chartHistoryStatus",
                revision: cycle + 1,
                historyRevision: 0,
                bounds: { min: 1000, max: 1100 + cycle * 33 }
            });
            w.draw(1000 + cycle * 200);
            assert.strictEqual(
                compositePage.document.getElementById("rate").textContent,
                "0.0kb/s | 30.3Hz",
                "composite-only sampling updates the measured rate without plotted members"
            );
            assert.ok(compositePage.document.getElementById("chartEmpty").textContent.includes("member"));
            assert.strictEqual(w.historyLoading.hidden, true);
        }
        assert.strictEqual(compositePage.messages.filter((message) => message.type === "chartViewport").length, 0);
        compositePage.send({ type: "liveStatus", running: false, actualHz: 0 });
        compositePage.send({ type: "liveCompositeSample", actualHz: 30.3, samples: [] });
        assert.strictEqual(
            compositePage.document.getElementById("rate").textContent,
            "0.0kb/s | 0.0Hz",
            "late samples do not restore the rate after stop"
        );
        compositePage.assertHealthy();
    } finally {
        compositePage.close();
    }

    // Values in flight before the clear acknowledgement are dropped; only the matching acknowledgement resumes them.
    const clearing = render(getLiveWatchContent({}, "en"));
    try {
        const w = clearing.window;
        clearing.send({ type: "watchList", items: [{ name: "tick", type: "u32", address: 0x20000000 }] });
        clearing.send({ type: "chartValues", samples: [{ name: "tick", value: 1, t: 1000 }], t: 1000 });
        clearing.document.getElementById("clear").click();
        clearing.document.getElementById("clear").click();
        const revision = w.historyRevision;
        assert.strictEqual(clearing.messages.at(-1).type, "clearSamplingHistory");
        for (const historyRevision of [revision - 1, revision, -1, "3", undefined, Number.MAX_SAFE_INTEGER + 1]) {
            clearing.send({ type: "debugSessionChanged", historyRevision });
            assert.strictEqual(w.historyRevision, revision);
            assert.strictEqual(w.historyClearPending, true, "only a newer session generation supersedes the clear");
        }
        clearing.send({ type: "chartValues", samples: [{ name: "tick", value: 99, t: 2000 }], t: 2000 });
        assert.strictEqual(
            w.eval("state").latest.tick,
            null,
            "values sent before the clear acknowledgement are discarded"
        );
        for (const historyRevision of [revision - 1, -1, "3", undefined]) {
            clearing.send({ type: "samplingHistoryCleared", historyRevision });
            assert.strictEqual(w.historyClearPending, true);
        }
        clearing.send({ type: "samplingHistoryCleared", historyRevision: revision });
        clearing.send({ type: "chartValues", samples: [{ name: "tick", value: 7, t: 3000 }], t: 3000 });
        clearing.send({ type: "debugSessionChanged", historyRevision: revision - 1 });
        clearing.send({ type: "chartHistoryReady", historyRevision: revision - 1 });
        assert.strictEqual(w.historyRevision, revision);
        assert.strictEqual(w.eval("state").latest.tick, 7);
        w.clearHistory();
        clearing.send({ type: "debugSessionChanged", historyRevision: revision + 4 });
        assert.strictEqual(w.historyRevision, revision + 4);
        assert.strictEqual(w.historyClearPending, false, "session changes clear the view without erasing the archive");
        clearing.send({ type: "debugSessionChanged", historyRevision: "invalid" });
        assert.strictEqual(w.historyRevision, revision + 5);
        assert.strictEqual(clearing.messages.at(-1).historyRevision, revision + 5);
        clearing.assertHealthy();
    } finally {
        clearing.close();
    }

    console.log("Remote viewport, silent history, stale replies, freeze, clear races and raw export UI tests passed");
}

function spectrumPage(count = 256, initial = {}) {
    const clock = new FakeClock();
    const page = render(getLiveWatchContent({}, "en"), initial, { clock });
    const w = page.window,
        host = chartHistoryHost(page),
        el = (id) => page.document.getElementById(id);
    const canvas = el("fftCanvas");
    Object.defineProperties(canvas, { clientWidth: { value: 802 }, clientHeight: { value: 248 } });
    Object.defineProperty(el("chartWrap"), "clientHeight", { value: 640 });
    page.send({ type: "watchList", items: [{ name: "tone", type: "f64", address: 0x20000000, size: 8 }] });
    host.samples(
        Array.from({ length: count }, (_, i) => ({
            name: "tone",
            value: Math.sin((2 * Math.PI * i) / 16),
            t: 1000 + i
        }))
    );
    host.draw(100);
    const requests = () => page.messages.filter((m) => m.type === "chartFft");
    function change(id, value) {
        el(id).value = value;
        el(id).dispatchEvent(new w.Event("change"));
    }
    function pick(id, value) {
        el(id).querySelector(`button[data-value="${value}"]`).click();
    }
    const frames = new Map();
    let frameId = 0;
    w.requestAnimationFrame = (fn) => {
        frames.set(++frameId, fn);
        return frameId;
    };
    w.cancelAnimationFrame = (id) => frames.delete(id);
    const flushFrame = () => {
        for (const [id, fn] of [...frames]) {
            frames.delete(id);
            fn(clock.now());
        }
    };
    function pointer(element, type, x, y, init = {}) {
        element.dispatchEvent(new w.MouseEvent(type, { clientX: x, clientY: y, button: 0, ...init }));
        flushFrame();
    }
    return { page, w, clock, host, el, requests, change, pick, pointer, canvas, flushFrame };
}

(async () => {
    await scenario("FFT and time CSV reuse the dialog without sharing ranges, units or selections", () => {
        const { page, w, el, host, pick, change } = spectrumPage();
        try {
            el("fftToggle").click();
            host.pump();
            assert(!el("fftExport").disabled);
            change("fftPeakHold", "hold");
            pick("fftYMode", "rms");
            pick("fftXScale", "log");
            w.chartAction("gain", { name: "tone", gain: 2 });
            el("fftExport").click();
            assert.match(el("exportFileName").placeholder, /^emberprobe-fft-/);
            assert(el("exportCustom").hidden && !el("exportSpectrum").hidden);
            assert(el("exportHold").checked && el("exportParameters").checked);
            assert.equal(el("exportUnit").value, "rms");
            el("exportFrequency").value = "visible";
            el("exportUnit").value = "linear";
            el("exportParameters").checked = false;
            el("exportFileName").value = "tone.CSV";
            w.chartAction("gain", { name: "tone", gain: 5 });
            // Model VS Code's structured clone so typed FFT buffers survive the round trip.
            w.api.postMessage = (m) => page.messages.push(structuredClone(m));
            el("exportApply").click();
            const message = page.messages.at(-1);
            assert.equal(message.type, "exportCsv");
            assert.equal(message.fileName, "tone.csv");
            const { spectrum } = message;
            assert.equal(spectrum.series[0].gain, 2);
            assert.equal(spectrum.unit, "linear");
            const { prepare } = require("../src/webview/liveWatch/fftCsv");
            const { csvHeaderField } = require("../src/services/samplingArchive");
            const plan = prepare(spectrum, csvHeaderField);
            assert.equal(plan.rows, 128, "log viewport excludes DC and includes Nyquist");
            const csv = [...plan.chunks()].join("").split("\r\n");
            assert.equal(csv[0], "\uFEFFFrequency_Hz,tone_Peak,tone_Hold_Peak");
            assert.equal(Number(csv[16].split(",")[0]), 62.5);
            assert(Math.abs(Number(csv[16].split(",")[1]) - 2) < 0.01);
            el("export").click();
            page.send({
                type: "samplingArchiveInfo",
                openExport: true,
                historyRevision: 0,
                variables: ["tone"],
                firstTimestampMs: 1,
                lastTimestampMs: 2
            });
            assert(!el("exportCustom").hidden && el("exportSpectrum").hidden);
            assert.match(el("exportFileName").placeholder, /^emberprobe-live-/);
            el("exportCancel").click();
            page.assertHealthy();
        } finally {
            page.close();
        }
    });
    await scenario("FFT is opt-in, resizable, maximizable and restored from panel state", async () => {
        const { page, w, clock, el, requests, pointer, host, change, pick } = spectrumPage();
        try {
            await clock.advance(500);
            assert.equal(requests().length, 0);
            el("fftToggle").click();
            assert(!el("fftPane").hidden && !el("fftSplitter").hidden);
            assert.equal(requests().length, 1);
            host.pump();
            assert.match(el("fftSummary").textContent, /62.5 Hz.*Δf.*1 kHz.*256\/256/);
            assert(el("fftSummary").querySelector(".fft-stat-p1 b"));
            assert(el("fftSummary").querySelector(".fft-stat-df b"));
            assert(el("fftSummary").querySelector(".fft-stat-fs b"));
            assert(el("fftSummary").querySelector(".fft-stat-mn b"));
            assert(!el("fftLegend"));
            assert(!el("fftFocusBtn").hidden);
            assert.equal(el("fftFocusBtn").disabled, true);
            assert(!el("fftPeakHoldBtn"));
            assert(w.chartState.analysisRange, "sets time-domain FFT highlight range");
            const split = el("fftSplitter"),
                before = page.getState().fft.heightRatio;
            pointer(split, "pointerdown", 40, 300);
            pointer(split, "pointermove", 40, 236);
            pointer(split, "pointerup", 40, 236);
            assert(Math.abs(page.getState().fft.heightRatio - before - 0.1) < 1e-6);
            split.dispatchEvent(new w.KeyboardEvent("keydown", { key: "ArrowDown" }));
            assert(Math.abs(page.getState().fft.heightRatio - before - 0.05) < 1e-6);
            el("fftMaximize").click();
            assert(el("chartWrap").classList.contains("fft-maximized") && split.hidden);
            // Settings popover opens and closes cleanly
            el("fftSettingsToggle").click();
            assert(!el("fftSettingsPopup").hidden);
            assert.equal(el("fftSettingsToggle").getAttribute("aria-expanded"), "true");
            change("fftSource", "latest");
            host.pump();
            assert.equal(requests().at(-1).range, null);
            change("fftSize", "512");
            host.pump();
            for (const window of w.EmberProbeFftEngine.WINDOWS) {
                change("fftWindow", window);
                host.pump();
                assert.equal(requests().at(-1).options.window, window);
                assert.match(el("fftSummary").textContent, /256\/512/);
            }
            el("fftRemoveDc").click();
            host.pump();
            assert.equal(requests().at(-1).options.removeDc, false);
            change("fftPeakHold", "decay");
            change("fftAverage", "8");
            el("fftHarmonics").click();
            el("fftShowPeaks").click();
            el("fftSnapPeak").click();
            el("fftShowGate").click();
            assert.equal(w.chartState.analysisRange, null, "disabling time gate clears highlight");
            pick("fftYMode", "rms");
            pick("fftXScale", "log");
            page.document.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape" }));
            assert(el("fftSettingsPopup").hidden);
            const restored = spectrumPage(256, page.getState());
            try {
                assert.deepStrictEqual(restored.page.getState().fft, page.getState().fft);
                assert(restored.el("chartWrap").classList.contains("fft-maximized"));
                assert.equal(restored.el("fftWindow").value, "rect");
                assert(!restored.el("fftRemoveDc").checked);
                assert.equal(restored.el("fftPeakHold").value, "decay");
                assert.equal(restored.el("fftAverage").value, "8");
                assert(restored.el("fftHarmonics").checked);
                assert(!restored.el("fftShowPeaks").checked);
                assert(!restored.el("fftSnapPeak").checked);
                assert(!restored.el("fftShowGate").checked);
                assert.equal(
                    restored.el("fftYMode").querySelector('button[data-value="rms"]').getAttribute("aria-pressed"),
                    "true"
                );
                assert.equal(
                    restored.el("fftXScale").querySelector('button[data-value="log"]').getAttribute("aria-pressed"),
                    "true"
                );
            } finally {
                restored.page.close();
            }
            el("fftMaximize").click();
            assert(!split.hidden);
            el("fftToggle").click();
            const n = requests().length;
            host.status();
            await clock.advance(600);
            assert(!page.getState().fft.open && el("fftPane").hidden);
            assert.equal(w.chartState.analysisRange, null);
            assert.equal(requests().length, n);
        } finally {
            page.close();
        }
    });
    await scenario("FFT gain, axes, crosshair, zoom and pan are local and independent of normalization", () => {
        const { page, w, el, requests, pointer, canvas, host, pick } = spectrumPage();
        try {
            el("fftToggle").click();
            host.pump();
            const tooltip = el("fftTooltip");
            // padL=64, padR=18 -> pw=720; 62.5Hz / 500Hz * 720 = 90 -> x=154
            pointer(canvas, "pointermove", 154, 90);
            assert(!tooltip.hidden);
            assert.match(tooltip.textContent, /f = 62\.5 Hz.*T = 16 ms.*tone.*0 dB/);
            pick("fftYMode", "linear");
            pointer(canvas, "pointermove", 154, 90);
            assert.match(tooltip.textContent, /tone10 dB/);
            w.chartAction("gain", { name: "tone", gain: 2 });
            assert.match(tooltip.textContent, /tone26\.021 dB/);
            const before = tooltip.textContent;
            el("norm").click();
            host.draw(300);
            pointer(canvas, "pointermove", 154, 90);
            assert.equal(tooltip.textContent, before);
            pick("fftYMode", "rms");
            pointer(canvas, "pointermove", 154, 90);
            assert.match(tooltip.textContent, /tone1\.414/);
            page.send({ type: "seriesStyles", styles: { tone: { color: "#123456", line: "dashed" } } });
            pick("fftXScale", "log");
            pointer(canvas, "pointermove", 64, 90);
            assert.match(tooltip.textContent, /3\.906 Hz/);
            pick("fftXScale", "linear");
            const wheel = (shiftKey) =>
                canvas.dispatchEvent(new w.WheelEvent("wheel", { clientX: 424, clientY: 100, deltaY: -120, shiftKey }));
            wheel(false);
            wheel(true);
            pointer(canvas, "pointermove", 64, 90);
            assert.doesNotMatch(tooltip.textContent, /f = 0 Hz/);
            // Pure horizontal pan keeps view moving while vertical drag pans Y too
            pointer(canvas, "pointerdown", 200, 100);
            pointer(canvas, "pointermove", 272, 105);
            pointer(canvas, "pointerup", 272, 105);
            pointer(canvas, "dblclick", 64, 90);
            pointer(canvas, "pointermove", 64, 90);
            assert.match(tooltip.textContent, /f = 0 Hz.*T = —/);
            pointer(canvas, "pointerleave", 0, 0);
            assert(tooltip.hidden);
            assert.equal(requests().length, 1);
        } finally {
            page.close();
        }
    });
    await scenario("FFT horizontal pan preserves autoY, vertical pan locks Y and view persists across freeze", () => {
        const { page, w, el, requests, host, pointer, canvas } = spectrumPage();
        try {
            let state;
            const paint = w.EmberProbeFftChart.paint;
            w.EmberProbeFftChart.paint = (...args) => {
                state = args[3];
                return paint(...args);
            };
            el("fftToggle").click();
            host.pump();
            canvas.dispatchEvent(new w.WheelEvent("wheel", { clientX: 424, clientY: 100, deltaY: -120 }));
            const zoomed = state.viewX;
            // Pure horizontal drag keeps autoY enabled
            pointer(canvas, "pointerdown", 200, 100);
            pointer(canvas, "pointermove", 220, 100);
            pointer(canvas, "pointerup", 220, 100);
            assert.equal(state.autoY, true, "pure horizontal pan preserves autoY");
            assert.notEqual(state.viewX.min, zoomed.min);
            // Vertical drag switches to manual Y
            pointer(canvas, "pointerdown", 200, 100);
            pointer(canvas, "pointermove", 200, 112);
            assert.equal(state.autoY, false, "vertical pan disables autoY");
            pointer(canvas, "pointerup", 200, 112);
            const { viewX, viewY } = state;
            assert(Number.isFinite(viewY.min));
            w.freezeChart();
            assert(el("fftEmpty").hidden);
            host.pump();
            assert(requests().at(-1).snapshotId);
            assert.equal(state.viewX, viewX);
            assert.equal(state.viewY, viewY);
            assert.equal(state.autoY, false);
        } finally {
            page.close();
        }
    });
    await scenario("FFT supports interactive markers, harmonics, box zoom, peak hold, focus legend and hotkeys", () => {
        const { page, w, el, requests, pointer, canvas, clock } = spectrumPage();
        try {
            page.send({
                type: "watchList",
                items: ["chA", "chB"].map((name, i) => ({ name, type: "f64", address: 0x20000000 + i * 8, size: 8 }))
            });
            el("fftToggle").click();
            const makeTone = (name, binPeriod, amp) =>
                w.EmberProbeFftEngine.computeSeriesFft(
                    {
                        name,
                        item: { type: "f64" },
                        times: Float64Array.from({ length: 256 }, (_, i) => 1000 + i),
                        values: Float64Array.from(
                            { length: 256 },
                            (_, i) => amp * Math.sin((2 * Math.PI * i) / binPeriod)
                        )
                    },
                    { window: "rect", removeDc: true }
                );
            const s1 = [makeTone("chA", 16, 2), makeTone("chB", 8, 1)];
            page.send({ ...requests().at(-1), type: "chartFftResult", series: s1 });
            // Compact header focus selector lets user switch focus channel without an in-plot legend list
            assert(!el("fftFocusBtn").disabled);
            el("fftFocusBtn").click();
            assert(!el("fftFocusPopup").hidden);
            const focusOptions = [...el("fftFocusPopup").querySelectorAll(".fft-focus-option")];
            assert.equal(focusOptions.length, 2);
            assert.equal(focusOptions[0].getAttribute("aria-selected"), "true");
            assert.match(el("fftSummary").textContent, /62\.5 Hz/);
            focusOptions[1].click();
            assert(el("fftFocusPopup").hidden);
            assert.match(el("fftSummary").textContent, /125 Hz/);
            el("fftExport").click();
            el("exportInvert").click();
            el("exportApply").click();
            assert(!el("exportWarn").hidden);
            el("exportFocus").click();
            assert.deepEqual(
                Array.from(w.eval("exportDialog").selected(), (s) => s.name),
                ["chB"]
            );
            assert(el("exportHold").disabled);
            el("exportCancel").click();
            assert.equal(
                el("fftFocusPopup").querySelector('[data-series-name="chB"]').getAttribute("aria-selected"),
                "true"
            );

            // Click places M1, second click places M2 with Δf / ratio / ΔdB HUD
            pointer(canvas, "pointerdown", 154, 90);
            pointer(canvas, "pointerup", 154, 90);
            assert(!el("fftMarkerHud").hidden);
            assert.match(el("fftMarkerHud").textContent, /M1/);
            pointer(canvas, "pointerdown", 244, 90);
            pointer(canvas, "pointerup", 244, 90);
            assert.match(el("fftMarkerHud").textContent, /M1.*M2.*Δf.*×/);

            // Drag M1 marker handle horizontally
            pointer(canvas, "pointerdown", 154, 22);
            pointer(canvas, "pointermove", 200, 22);
            pointer(canvas, "pointerup", 200, 22);
            assert(!el("fftMarkerHud").hidden);

            // Enable harmonics and peak hold via settings + hotkey
            el("fftHarmonics").click();
            assert(!el("fftPeakHoldBtn"));
            el("fftPeakHold").value = "hold";
            el("fftPeakHold").dispatchEvent(new w.Event("change"));
            assert.equal(el("fftClearHold").disabled, false);
            el("fftClearHold").click();

            // Box zoom with Shift+drag
            pointer(canvas, "pointerdown", 120, 40, { shiftKey: true });
            pointer(canvas, "pointermove", 320, 140, { shiftKey: true });
            pointer(canvas, "pointerup", 320, 140, { shiftKey: true });
            pointer(canvas, "pointermove", 64, 90);
            assert.doesNotMatch(el("fftTooltip").textContent, /f = 0 Hz/);

            // Double-click resets zoom without adding a stray marker
            pointer(canvas, "pointerdown", 154, 90);
            pointer(canvas, "pointerup", 154, 90);
            pointer(canvas, "dblclick", 154, 90);
            pointer(canvas, "pointermove", 64, 90);
            assert.match(el("fftTooltip").textContent, /f = 0 Hz/);

            // Right-click clears markers; hotkeys toggle log, hold and reset
            canvas.dispatchEvent(new w.MouseEvent("contextmenu", { cancelable: true }));
            assert(el("fftMarkerHud").hidden);
            canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "l" }));
            assert.equal(
                el("fftXScale").querySelector('button[data-value="log"]').getAttribute("aria-pressed"),
                "true"
            );
            canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "h" }));
            assert.equal(el("fftPeakHold").value, "off");
            canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "r" }));
            assert(clock);
        } finally {
            page.close();
        }
    });
    await scenario("FFT ignores stale replies and cancels work across snapshots and history clears", async () => {
        const { page, w, el, requests, host, change, clock } = spectrumPage();
        try {
            el("fftToggle").click();
            const first = requests()[0];
            const reply = { ...first, type: "chartFftResult", error: "failure" };
            for (const stale of [
                { requestId: 0 },
                { historyRevision: 10 },
                { snapshotId: "old" },
                { configKey: "other" }
            ]) {
                page.send({ ...reply, ...stale });
                assert.match(el("fftEmpty").textContent, /Calculating/);
            }
            change("fftWindow", "rect");
            change("fftSize", "512");
            assert.equal(requests().length, 1);
            page.send(reply);
            assert.equal(requests().length, 2);
            assert.equal(requests()[1].options.fftSize, 512);
            assert.match(el("fftEmpty").textContent, /Calculating/);
            host.pump();
            w.freezeChart();
            host.pump();
            assert(requests().at(-1).snapshotId);
            const frozen = requests().at(-1);
            w.resumeChart();
            assert(!requests().at(-1).snapshotId);
            page.send({ ...frozen, type: "chartFftResult", error: "old" });
            host.pump();
            assert(el("fftEmpty").hidden);
            change("fftWindow", "hann");
            const last = requests().at(-1);
            w.clearHistory();
            page.send({ ...last, type: "chartFftResult", error: "old" });
            host.pump();
            await clock.advance(1000);
            assert.equal(requests().at(-1), last);
            assert.match(el("fftEmpty").textContent, /No samples/);
            assert.equal(el("fftSummary").textContent, "");
        } finally {
            page.close();
        }
    });
    await scenario("FFT cuts over at rate changes without clearing the waveform or accepting old replies", async () => {
        const { page, w, el, requests, host, clock, change } = spectrumPage();
        try {
            page.send({ type: "liveStatus", running: true, canRead: true });
            w.chartState.follow = true;
            el("fftToggle").click();
            host.pump();
            assert(w.chartState.analysisRange);
            change("fftWindow", "rect"); // Leave an old request in flight.
            change("frequency", "50");
            page.send({ type: "liveFrequency", frequencyHz: 50 });
            host.pump();
            assert(!w.chartState.analysisRange);
            const add = async (start, dt, count) => {
                host.samples(
                    Array.from({ length: count }, (_, i) => ({
                        name: "tone",
                        value: Math.sin((2 * Math.PI * i) / 8),
                        t: start + i * dt
                    }))
                );
                w.chartState.x = { min: 1000, max: start + (count - 1) * dt };
                w.publishViewport();
                await clock.advance(100);
                host.pump();
            };
            await add(1275, 20, 15);
            assert.match(el("fftEmpty").textContent, /Too few/);
            await add(1575, 20, 1);
            assert.equal(w.chartState.analysisRange.min, 1275);
            assert.equal(w.chartState.analysisRange.max, 1575);
            assert.equal(host.store.status("panel").bounds.min, 1000);
            page.send({ type: "liveFrequency", frequencyHz: 50 });
            assert(w.chartState.analysisRange, "duplicate acknowledgement preserves the FFT");
            change("fftSource", "latest");
            host.pump();
            w.chartState.follow = false;
            page.send({ type: "liveUnlimited", enabled: true });
            await add(1576, 1, 32);
            assert(requests().at(-1).range.min > 1575);
            assert.equal(w.chartState.analysisRange.max, 1607);
            page.send({ type: "liveStatus", running: true, recoveringSampling: true });
            page.send({ type: "liveStatus", running: true, recoveringSampling: false });
            await add(1627, 20, 32);
            assert(requests().at(-1).range.min > 1607);
            assert.equal(w.chartState.analysisRange.max, 2247);
            w.freezeChart();
            host.pump();
            const frozen = requests().at(-1);
            page.send({ type: "liveUnlimited", enabled: false });
            await add(2257, 10, 32);
            assert.equal(requests().at(-1), frozen);
            w.resumeChart();
            host.pump();
            assert.equal(w.chartState.analysisRange.max, 2567);
            assert(requests().at(-1).range.min > 2247);
            w.clearHistory();
            host.pump();
            await add(1000, 1, 32);
            assert.equal(requests().at(-1).range, null);
            assert.equal(w.chartState.analysisRange.max, 1031);
            page.send({ type: "liveStatus", running: false });
            page.send({ type: "liveFrequency", frequencyHz: 80 });
            assert.equal(w.chartState.analysisRange.max, 1031);
            el("fftToggle").click();
            page.send({ type: "liveStatus", running: true });
            await add(1051, 20, 16);
            el("fftToggle").click();
            host.pump();
            assert.equal(w.chartState.analysisRange.min, 1051);
            assert.equal(w.chartState.analysisRange.max, 1351);
        } finally {
            page.close();
        }
    });
    await scenario("Latest FFT retains its read limit through repeated missing tails until a rate change", async () => {
        const { page, w, el, requests, host, clock } = spectrumPage(512, { fft: { sourceMode: "latest" } });
        try {
            page.send({ type: "liveStatus", running: true });
            el("fftToggle").click();
            host.pump();
            const broken = Array.from({ length: 2048 }, (_, i) => ({
                name: "tone",
                t: 1512 + i,
                value: i % 8 ? 1 : null
            }));
            host.samples(broken);
            for (let i = 0; i < 4; i++) {
                host.samples([{ name: "tone", t: 3560 + i, value: null }]);
                await clock.advance(100);
                const req = requests().at(-1);
                assert.deepStrictEqual(req.options.autoSizes, [["tone", 1024]]);
                host.pump();
                assert.equal(w.chartState.analysisRange, null);
                assert.match(el("fftEmpty").textContent, /Too few/);
            }
            page.send({ type: "liveFrequency", frequencyHz: 50 });
            host.samples([{ name: "tone", t: 3583, value: 1 }]);
            await clock.advance(100);
            assert.deepStrictEqual(requests().at(-1).options.autoSizes, []);
        } finally {
            page.close();
        }
    });
    await scenario(
        "High-rate FFT keeps the viewport duration and anchor across asynchronous follow frames",
        async () => {
            const { page, w, el, host, clock, requests } = spectrumPage();
            try {
                page.send({ type: "liveStatus", running: true });
                const add = (start, count) =>
                    host.samples(
                        Array.from({ length: count }, (_, i) => ({ name: "tone", t: start + i / 32, value: i }))
                    );
                add(1300 + 1 / 32, 32000);
                const c = w.chartState;
                c.follow = true;
                c.bounds = { min: 1000, max: 2250 };
                c.x = { min: 1700, max: 2100 };
                el("fftToggle").click();
                assert.deepStrictEqual(requests()[0].range, { min: 1900, max: 2300 });
                add(2300 + 1 / 32, 1600);
                host.pump();
                const exact = c.analysisRange;
                assert.equal(exact.fftSize, 8192, "display lag cannot promote a 400 ms viewport to 16384 points");
                assert.equal(exact.max, 2300);
                assert.equal(exact.liveAnchored, true, "an in-flight status update cannot detach the gate");
                c.bounds.max = 2350;
                for (const max of [2250, 2299, 2300, 2301, 2349]) {
                    c.x = { min: max - 400, max };
                    const band = w.viewportController.displayHighlightRange(true);
                    assert.equal(band.max, max);
                    assert.equal(band.min - c.x.min, 400 - 8191 / 32);
                    assert.strictEqual(w.viewportController.displayHighlightRange(false), exact);
                }
                c.x = { min: 2401, max: 2801 };
                assert.strictEqual(
                    w.viewportController.displayHighlightRange(true),
                    exact,
                    "a stale gate stops following"
                );
                assert.equal(requests().length, 1, "painting cannot schedule FFT work");
                c.x = { min: 1950, max: 2350 };
                await clock.advance(40);
                host.pump();
                assert.equal(requests().length, 2);
                assert.equal(c.analysisRange.max, 2350);
                assert.equal(c.analysisRange.fftSize, 8192);
            } finally {
                page.close();
            }
        }
    );
    await scenario("FFT display filters only small full-window jitter and never changes measured timestamps", () => {
        const { page, w } = spectrumPage();
        try {
            const c = w.chartState;
            c.bounds = { min: 0, max: 2000 };
            c.geometry = { pw: 800 };
            const gate = (max, width, overrides = {}) => {
                c.x = { min: max - 400, max };
                w.viewportController.setHighlightRange({
                    name: "tone",
                    sourceMode: "viewport",
                    sampleCount: 8192,
                    fftSize: 8192,
                    min: max - width,
                    max,
                    liveAnchored: true,
                    anchorUntil: max + 500,
                    ...overrides
                });
                const shown = w.viewportController.displayHighlightRange(true);
                assert.equal(c.analysisRange.min, max - width);
                assert.strictEqual(w.viewportController.displayHighlightRange(false), c.analysisRange);
                return shown.max - shown.min;
            };
            assert.equal(gate(1000, 250), 250);
            assert.equal(gate(1040, 250.25), 250);
            assert.equal(gate(1080, 260), 252);
            assert.equal(gate(1080, 260), 252, "replaying the same frame cannot advance the filter");
            assert.equal(gate(1120, 255, { name: "other" }), 255);
            assert.equal(gate(1160, 250, { name: "other", sampleCount: 8000 }), 250);
            assert.equal(gate(1200, 125), 125);
            assert.equal(gate(1240, 250), 250, "real rate changes apply immediately");
        } finally {
            page.close();
        }
    });
    await scenario("A held pre-gap FFT interval stays on the samples it analyzed", async () => {
        const { page, w, el, host, clock } = spectrumPage(256, { fft: { fftSize: 256 } });
        try {
            page.send({ type: "liveStatus", running: true });
            w.chartState.follow = true;
            el("fftToggle").click();
            host.pump();
            host.store.markGap("panel");
            host.samples(Array.from({ length: 32 }, (_, i) => ({ name: "tone", t: 1556 + i, value: 1 })));
            w.chartState.x = { min: 1000, max: 1587 };
            w.chartState.bounds = { ...w.chartState.x };
            w.publishViewport();
            await clock.advance(200);
            host.pump();
            const band = w.viewportController.displayHighlightRange(true);
            assert.equal(band.max, 1255);
            assert.equal(band.min, 1000);
            assert.equal(band.liveAnchored, false);
        } finally {
            page.close();
        }
    });
    await scenario(
        "Fixed FFT applies the sample-age cap only while live, including latest outside follow",
        async () => {
            const { page, w, el, requests, host, clock, change } = spectrumPage(4096, { fft: { fftSize: 4096 } });
            try {
                page.send({ type: "liveStatus", running: true });
                w.chartState.follow = false;
                change("fftSource", "latest");
                el("fftToggle").click();
                host.pump();
                assert.equal(requests().at(-1).options.live, true);
                host.store.markGap("panel");
                host.samples(Array.from({ length: 520 }, (_, i) => ({ name: "tone", t: 5096 + i, value: i })));
                await clock.advance(50);
                host.pump();
                assert.equal(w.chartState.analysisRange.max, 5615);
                w.freezeChart();
                host.pump();
                assert.equal(requests().at(-1).options.live, undefined);
                assert.equal(w.chartState.analysisRange.max, 5095);
                w.resumeChart();
                host.pump();
                assert.equal(w.chartState.analysisRange.max, 5615);
                page.send({ type: "liveStatus", running: false });
                await clock.advance(50);
                host.pump();
                assert.equal(requests().at(-1).options.live, undefined);
                assert.equal(w.chartState.analysisRange.max, 5095);
            } finally {
                page.close();
            }
        }
    );
    await scenario("A historical FFT zoom settles even while live history bounds keep advancing", async () => {
        const { page, w, el, requests, host, clock } = spectrumPage();
        try {
            page.send({ type: "liveStatus", running: true });
            el("fftToggle").click();
            host.pump();
            w.chartState.follow = false;
            w.chartState.x = { min: 1020, max: 1140 };
            w.publishViewport();
            const prev = requests().length;
            for (let i = 0; i < 6; i++) {
                w.chartState.bounds = { min: 1000, max: 1260 + i };
                w.publishViewport();
                await clock.advance(30);
                host.pump();
            }
            assert.equal(requests().length, prev + 1);
            assert.equal(w.chartState.analysisRange.max, 1140);
            page.send({ type: "liveFrequency", frequencyHz: 100 });
            assert.equal(w.chartState.analysisRange.max, 1140);
        } finally {
            page.close();
        }
    });
    await scenario("Live averaging keeps the full auto FFT on freeze and stop until Welch is selected", async () => {
        const { page, w, el, host, requests, clock, change } = spectrumPage(16384);
        try {
            w.chartState.follow = true;
            w.chartState.x = { min: 1000, max: 17383 };
            page.send({ type: "liveStatus", running: true });
            assert(el("fftWelch").disabled);
            change("fftAverage", "8");
            el("fftToggle").click();
            host.pump();
            const fullSize = () => {
                const { options } = requests().at(-1);
                assert.equal(options.fftSize, "auto");
                assert.equal(options.welch, undefined);
                assert.equal(options.welchTarget, undefined);
                assert.match(el("fftSummary").textContent, /16384\/16384/);
            };
            fullSize();
            w.freezeChart();
            host.pump();
            assert(requests().at(-1).snapshotId);
            fullSize();
            w.resumeChart();
            host.pump();
            page.send({ type: "liveStatus", running: false });
            await clock.advance(100);
            host.pump();
            assert.equal(requests().at(-1).options.autoSizes, undefined);
            fullSize();
            el("fftWelch").click();
            host.pump();
            assert.equal(requests().at(-1).options.welchTarget, 8);
            assert.match(el("fftSummary").textContent, /16384\/2048/);
            assert.match(el("fftActiveChips").textContent, /Welch 15×/);
            el("fftWelch").click();
            host.pump();
            fullSize();
        } finally {
            page.close();
        }
    });
    await scenario(
        "Auto follows sampling, restores full history on inspection and accepts old saved settings",
        async () => {
            const { page, w, el, host, requests, clock, change } = spectrumPage(4096, { fft: { fftSize: "live" } });
            try {
                el("fftToggle").click();
                host.pump();
                assert.equal(el("fftSize").value, "auto");
                assert.equal(page.getState().fft.fftSize, "auto");
                assert.equal(requests().at(-1).options.autoSizes, undefined);
                w.chartState.follow = true;
                page.send({ type: "liveStatus", running: true });
                await clock.advance(40);
                host.pump();
                assert.match(el("fftSummary").textContent, /4096\/4096/);
                change("fftSource", "latest");
                host.pump();
                assert.match(el("fftSummary").textContent, /1024\/1024/);
                w.freezeChart();
                host.pump();
                assert.equal(requests().at(-1).options.autoSizes, undefined);
                assert.match(el("fftSummary").textContent, /4096\/4096/);
                w.resumeChart();
                host.pump();
                assert.match(el("fftSummary").textContent, /1024\/1024/);
                change("fftSize", "2048");
                host.pump();
                assert.equal(requests().at(-1).options.autoSizes, undefined);
                assert.match(el("fftSummary").textContent, /2048\/2048/);
            } finally {
                page.close();
            }
        }
    );
    await scenario(
        "Late page timers yield to current values and live FFT without blocking waveform detail",
        async () => {
            const { page, w, el, host, clock, requests } = spectrumPage();
            try {
                page.send({ type: "liveStatus", running: true, effectiveIntervalMs: 0 });
                page.send({ type: "liveUnlimited", enabled: true });
                w.chartState.follow = true;
                const schedule = w.setTimeout;
                w.setTimeout = (fn, ms) => schedule(fn, Math.max(1000, ms));
                const cell = page.document.querySelector(".var-value");
                const detail = () => page.messages.filter((m) => m.type === "chartViewport").length;
                const before = detail();
                const add = (value) => {
                    host.samples([{ name: "tone", t: clock.now() + 300, value }]);
                    // A structure and its individually charted members arrive in separate messages.
                    page.send({ type: "liveCompositeSample", samples: [{ name: "root", tree: { members: [] } }] });
                };
                await clock.advance(50);
                add(1);
                host.draw(clock.now());
                el("fftToggle").click();
                host.pump();
                const first = requests().length;
                assert.equal(cell.textContent, "1");
                w.Date.now = () => 0;
                await clock.advance(10);
                add(2);
                assert.equal(cell.textContent, "1");
                assert.equal(requests().length, first);
                await clock.advance(50);
                add(3);
                assert.equal(cell.textContent, "3");
                assert.equal(requests().length, first + 1);
                await clock.advance(50);
                add(4);
                assert.equal(requests().length, first + 1, "one FFT in flight");
                assert.equal(cell.textContent, "4");
                host.pump();
                w.draw(clock.now());
                host.pump();
                assert(detail() > before + 1, "time history still advances");
                await clock.advance(40);
                add(5);
                host.pump();
                const count = requests().length;
                await clock.advance(1100);
                host.pump();
                assert.equal(cell.textContent, "5", "a final timer still delivers the last value");
                assert.equal(requests().length, count, "cancelled timers cannot send duplicate requests");
                page.send({ type: "chartValues", samples: [], actualHz: 1444 });
                const title = el("rate").title;
                assert.match(title, /Value messages .*Max timer delay 950 ms.*Waveform updates [1-9]/);
                assert.match(title, /FFT .*Max timer delay 27 ms.*Max round trip 50 ms/);
                page.send({ type: "liveStatus", running: false });
                assert.equal(el("rate").title, "");
                page.send({ type: "liveStatus", running: true, effectiveIntervalMs: 0 });
                assert.doesNotMatch(el("rate").title, /timer delay/);
            } finally {
                page.close();
            }
        }
    );
    await scenario("FFT throttles live follow, coalesces busy requests and debounces viewport changes", async () => {
        const { page, w, el, requests, host, clock } = spectrumPage();
        try {
            page.send({ type: "liveStatus", running: true, canRead: true });
            w.chartState.follow = true;
            el("fftToggle").click();
            host.pump();
            assert.equal(requests()[0].options.fftSize, "auto");
            assert.deepStrictEqual(requests()[0].options.autoSizes, []);
            for (let i = 0; i < 2; i++) {
                w.chartState.x = { min: 1000 + i, max: 1255 + i };
                w.notifyAnalysis("viewport");
                await clock.advance(16);
            }
            assert.equal(requests().length, 1);
            await clock.advance(1);
            assert.equal(requests().length, 2);
            assert.deepStrictEqual(requests()[1].options.autoSizes, [["tone", 256]]);
            // While a worker is busy, only the newest request survives. A slow
            // response must leave time for the waveform before the next FFT.
            for (let i = 0; i < 10; i++) {
                w.chartState.x = { min: 1010 + i, max: 1260 + i };
                w.notifyAnalysis("viewport");
                await clock.advance(10);
            }
            assert.equal(requests().length, 2);
            host.pump();
            await clock.advance(24);
            assert.equal(requests().length, 2);
            await clock.advance(1);
            assert.equal(requests().length, 3);
            assert.deepStrictEqual(requests().at(-1).range, { min: 1019, max: 1269 });
            host.pump();
            host.status();
            await clock.advance(300);
            assert.equal(requests().length, 3, "identical status and range need no FFT");
            w.chartState.follow = false;
            w.notifyAnalysis("viewport");
            await clock.advance(100);
            w.chartState.x = { min: 1020, max: 1200 };
            w.notifyAnalysis("viewport");
            await clock.advance(119);
            assert.equal(requests().length, 3);
            await clock.advance(1);
            assert.equal(requests().length, 4);
            assert.deepStrictEqual(requests().at(-1).range, { min: 1020, max: 1200 });
            w.notifyAnalysis("viewport");
            el("fftToggle").click();
            await clock.advance(1000);
            assert.equal(requests().length, 4);
        } finally {
            page.close();
        }
    });
    await scenario(
        "FFT preserves focus/warning/marker DOM nodes across live updates and shows zoom cursors on axes",
        async () => {
            const { page, w, el, requests, host, pointer, canvas, clock } = spectrumPage();
            try {
                page.send({ type: "liveStatus", running: true, canRead: true });
                w.chartState.follow = true;
                el("fftToggle").click();
                host.pump();
                const sample = w.EmberProbeFftEngine.computeSeriesFft({
                    name: "tone",
                    item: { type: "f64" },
                    times: Float64Array.from({ length: 256 }, (_, i) => 1000 + i),
                    values: Float64Array.from({ length: 256 }, (_, i) => Math.sin((2 * Math.PI * i) / 16))
                });
                // Place a marker and inject a warning notice
                pointer(canvas, "pointerdown", 154, 90);
                pointer(canvas, "pointerup", 154, 90);
                const firstFocusOpt = el("fftFocusPopup").querySelector(".fft-focus-option");
                const firstClearBtn = el("fftMarkerHud").querySelector(".fft-marker-clear");
                assert(firstFocusOpt && firstClearBtn);

                // Trigger a live update with warnings and verify cooldown + DOM node identity stability
                host.samples([{ name: "tone", t: 1256, value: 0 }]);
                await clock.advance(50);
                const req = requests().at(-1);
                host.samples([{ name: "tone", t: 1257, value: 1 }]);
                await clock.advance(40);
                page.send({ ...req, type: "chartFftResult", series: [{ ...sample, resampled: true }] });
                // Pending non-urgent update must respect adaptive cooldown instead of spinning immediately
                assert.equal(requests().at(-1), req, "respects cooldown after fast live FFT result");
                const firstWarnBadge = el("fftWarnings").querySelector(".fft-warning-badge");
                assert(firstWarnBadge);
                await clock.advance(260);
                const nextReq = requests().at(-1);
                assert.notEqual(nextReq, req);
                page.send({ ...nextReq, type: "chartFftResult", series: [{ ...sample, resampled: true }] });
                assert.strictEqual(el("fftFocusPopup").querySelector(".fft-focus-option"), firstFocusOpt);
                assert.strictEqual(el("fftWarnings").querySelector(".fft-warning-badge"), firstWarnBadge);
                assert.strictEqual(el("fftMarkerHud").querySelector(".fft-marker-clear"), firstClearBtn);

                // Cursor checks: axes show ew-resize/ns-resize double arrows, corner stays default, markers use grab
                pointer(canvas, "pointermove", 200, 236);
                assert.equal(canvas.style.cursor, "ew-resize", "FFT X-axis shows ew-resize cursor");
                pointer(canvas, "pointermove", 20, 100);
                assert.equal(canvas.style.cursor, "ns-resize", "FFT Y-axis shows ns-resize cursor");
                pointer(canvas, "pointermove", 20, 236);
                assert.equal(canvas.style.cursor, "default", "FFT bottom-left corner stays default");
                const cornerWheel = new w.WheelEvent("wheel", {
                    clientX: 20,
                    clientY: 236,
                    deltaY: -120,
                    cancelable: true
                });
                canvas.dispatchEvent(cornerWheel);
                assert.equal(cornerWheel.defaultPrevented, false, "wheel in FFT corner does not zoom");
                pointer(canvas, "pointermove", 154, 90);
                assert.equal(canvas.style.cursor, "grab", "FFT marker uses grab cursor instead of ew-resize");
                const timeCanvas = el("chart");
                const tg = w.chartState.geometry;
                pointer(timeCanvas, "pointermove", 200, (tg?.padT ?? 18) + (tg?.ph ?? 100) + 12);
                assert.equal(timeCanvas.style.cursor, "ew-resize", "time X-axis shows ew-resize cursor");
                assert.equal(w.chartState.hoverAxis, "x");
                pointer(timeCanvas, "pointermove", 20, (tg?.padT ?? 18) + 20);
                assert.equal(timeCanvas.style.cursor, "ns-resize", "time Y-axis shows ns-resize cursor");
                assert.equal(w.chartState.hoverAxis, "y");
                pointer(timeCanvas, "pointerleave", 0, 0);
                assert.equal(w.chartState.hoverAxis, null);
                assert.equal(timeCanvas.style.cursor, "default");
            } finally {
                page.close();
            }
        }
    );
    await scenario("FFT bins align in Hz across sample rates and RMS preserves edge bins", () => {
        const { page, w, el, requests, pointer, canvas, pick } = spectrumPage();
        try {
            page.send({
                type: "watchList",
                items: ["slow", "fast"].map((name, i) => ({ name, type: "f64", address: 0x20000000 + i * 8, size: 8 }))
            });
            el("fftToggle").click();
            const series = ["slow", "fast"].map((name, k) =>
                w.EmberProbeFftEngine.computeSeriesFft(
                    {
                        name,
                        item: { type: "f64" },
                        times: Float64Array.from({ length: 256 }, (_, i) => i * (2 - k)),
                        values: Float64Array.from(
                            { length: 256 },
                            (_, i) => 2 + Math.cos(Math.PI * i) + Math.cos((2 * Math.PI * i * (2 - k)) / 16)
                        )
                    },
                    { removeDc: false, window: "rect" }
                )
            );
            const paint = w.EmberProbeFftChart.paint;
            let hover;
            w.EmberProbeFftChart.paint = (...args) => (hover = paint(...args));
            page.send({ ...requests().at(-1), type: "chartFftResult", series });
            pick("fftYMode", "rms");
            pointer(canvas, "pointermove", 154, 90);
            assert.deepStrictEqual(
                Array.from(hover.items, (i) => i.bin),
                [32, 16]
            );
            assert(hover.items.every((i) => Math.abs(i.amplitude - Math.SQRT1_2) < 1e-8));
            pointer(canvas, "pointermove", 64, 90);
            assert(hover.items.every((i) => i.amplitude === 2));
            pointer(canvas, "pointermove", 784, 90);
            assert.equal(hover.items.length, 1);
            assert.equal(hover.items[0].name, "fast");
            assert.equal(hover.items[0].amplitude, 1);
            // Rebuild with only the lower-rate channel while zoomed above its Nyquist frequency.
            const state = {
                ...w.eval("fftController").saved(),
                autoY: true,
                viewX: { min: 320, max: 420 },
                markers: []
            };
            paint(canvas, [series[0]], w.eval("analysisContext"), state, 1);
            assert.equal(state.viewX, null);
            assert.equal(state.geometry.x.max, 250);
        } finally {
            page.close();
        }
    });
    await scenario("FFT keeps marker frequency across focus changes and ignores invisible held peaks", async () => {
        const { page, w, el, requests, pointer, canvas, clock } = spectrumPage(256, {
            fft: { peakHoldMode: "hold", yMode: "linear" }
        });
        try {
            page.send({
                type: "watchList",
                items: ["fast", "slow"].map((name, i) => ({ name, type: "f64", address: 100 + i * 8, size: 8 }))
            });
            page.send({ type: "liveStatus", running: true, canRead: true });
            const paint = w.EmberProbeFftChart.paint;
            let state;
            w.EmberProbeFftChart.paint = (...args) => {
                state = args[3];
                return paint(...args);
            };
            el("fftToggle").click();
            function send(offset, peak) {
                const series = ["fast", "slow"].map((name, i) =>
                    w.EmberProbeFftEngine.computeSeriesFft({
                        name,
                        item: { type: "f64" },
                        times: Float64Array.from({ length: 256 }, (_, j) => 1000 + offset + j * (i + 1)),
                        values: Float64Array.from(
                            { length: 256 },
                            (_, j) => (i ? peak : 1) * Math.sin((2 * Math.PI * j) / 16)
                        )
                    })
                );
                page.send({ ...requests().at(-1), type: "chartFftResult", series });
            }
            send(0, 100);
            w.chartState.x = { min: 1000, max: 1560 };
            w.notifyAnalysis("viewport");
            await clock.advance(120);
            send(50, 1);
            assert(state.geometry.y.max < 2);
            assert(state.series[1].peakHoldMagnitudes[16] > 99);
            pointer(canvas, "pointerdown", 604, 80);
            pointer(canvas, "pointerup", 604, 80);
            el("fftFocusBtn").click();
            el("fftFocusPopup").querySelector('[data-series-name="slow"]').click();
            assert.match(el("fftMarkerHud").textContent, /375 Hz · —/);
            assert.equal(state.geometry.markerHits[0].x, 604);
            assert(state.geometry.y.max > 100);
        } finally {
            page.close();
        }
    });
    await scenario("Hovering a sidebar variable highlights the matching curve in FFT and dims others", () => {
        const { page, w, el, requests, flushFrame } = spectrumPage();
        try {
            page.send({
                type: "watchList",
                items: ["chA", "chB"].map((name, i) => ({ name, type: "f64", address: 0x20000000 + i * 8, size: 8 }))
            });
            page.send({
                type: "seriesStyles",
                styles: { chA: { color: "#112233", line: "solid" }, chB: { color: "#445566", line: "solid" } }
            });
            el("fftToggle").click();
            const strokes = [];
            const origGetContext = w.HTMLCanvasElement.prototype.getContext;
            w.HTMLCanvasElement.prototype.getContext = function (kind) {
                const ctx = origGetContext.call(this, kind);
                if (kind !== "2d" || !ctx) return ctx;
                const props = {};
                return new Proxy(ctx, {
                    set(_target, prop, value) {
                        props[prop] = value;
                        return true;
                    },
                    get(target, prop) {
                        if (prop === "stroke") {
                            return () => {
                                strokes.push({
                                    color: props.strokeStyle,
                                    width: props.lineWidth,
                                    alpha: props.globalAlpha
                                });
                            };
                        }
                        if (prop in props) return props[prop];
                        return target[prop];
                    }
                });
            };
            const makeTone = (name, binPeriod) =>
                w.EmberProbeFftEngine.computeSeriesFft(
                    {
                        name,
                        item: { type: "f64" },
                        times: Float64Array.from({ length: 256 }, (_, i) => 1000 + i),
                        values: Float64Array.from({ length: 256 }, (_, i) => Math.sin((2 * Math.PI * i) / binPeriod))
                    },
                    { window: "rect", removeDc: true }
                );
            page.send({
                ...requests().at(-1),
                type: "chartFftResult",
                series: [makeTone("chA", 16), makeTone("chB", 8)]
            });
            const curveStrokes = () =>
                strokes.filter((s) => (s.color === "#112233" || s.color === "#445566") && s.width > 1);

            // Hovering chB in sidebar highlights chB on top (width 3, alpha 1), dims chA (alpha 0.3),
            // and updates header focus button + telemetry temporarily while keeping chA selected in popup
            strokes.length = 0;
            w.chartAction("hover", "chB");
            flushFrame();
            let list = curveStrokes();
            assert.deepStrictEqual(list, [
                { color: "#112233", width: 1.2, alpha: 0.3 },
                { color: "#445566", width: 3, alpha: 1 }
            ]);
            assert.equal(el("fftFocusBtn").querySelector(".fft-focus-name").textContent, "chB");
            assert.match(el("fftSummary").textContent, /125 Hz/);
            assert.equal(
                el("fftFocusPopup").querySelector('[data-series-name="chA"]').getAttribute("aria-selected"),
                "true"
            );

            // Hovering an unplotted variable leaves all FFT curves un-dimmed and restores chA summary/header
            strokes.length = 0;
            w.chartAction("hover", "missing");
            flushFrame();
            list = curveStrokes();
            assert.deepStrictEqual(list, [
                { color: "#445566", width: 1.2, alpha: 0.48 },
                { color: "#112233", width: 1.8, alpha: 1 }
            ]);
            assert.equal(el("fftFocusBtn").querySelector(".fft-focus-name").textContent, "chA");
            assert.match(el("fftSummary").textContent, /62\.5 Hz/);

            // Re-hovering chB and then leaving restores default focused styling, header and summary
            w.chartAction("hover", "chB");
            flushFrame();
            assert.equal(el("fftFocusBtn").querySelector(".fft-focus-name").textContent, "chB");
            assert.match(el("fftSummary").textContent, /125 Hz/);
            strokes.length = 0;
            w.chartAction("hover", null);
            flushFrame();
            list = curveStrokes();
            assert.deepStrictEqual(list, [
                { color: "#445566", width: 1.2, alpha: 0.48 },
                { color: "#112233", width: 1.8, alpha: 1 }
            ]);
            assert.equal(el("fftFocusBtn").querySelector(".fft-focus-name").textContent, "chA");
            assert.match(el("fftSummary").textContent, /62\.5 Hz/);
        } finally {
            page.close();
        }
    });
    await scenario("FFT coalesces pointer paints, skips the hidden time canvas and repaints on restore", () => {
        const { page, w, el, host, canvas, flushFrame } = spectrumPage();
        try {
            el("fftToggle").click();
            host.pump();
            let plots = 0,
                timePlots = 0;
            const paint = w.EmberProbeFftChart.paint,
                timePaint = w.EmberProbeChart.paint;
            w.EmberProbeFftChart.paint = (...args) => {
                plots++;
                return paint(...args);
            };
            w.EmberProbeChart.paint = (...args) => {
                timePlots++;
                return timePaint(...args);
            };
            for (let i = 0; i < 100; i++)
                canvas.dispatchEvent(new w.MouseEvent("pointermove", { clientX: 100 + i, clientY: 100 }));
            assert.equal(plots, 0);
            flushFrame();
            assert.equal(plots, 1);
            el("fftMaximize").click();
            const vpBeforeMax = page.messages.filter((m) => m.type === "chartViewport").length;
            host.draw(400);
            assert.equal(timePlots, 0);
            assert.equal(
                page.messages.filter((m) => m.type === "chartViewport").length,
                vpBeforeMax,
                "maximized FFT must skip hidden time-chart viewport requests"
            );
            el("fftMaximize").click();
            host.draw(600);
            assert(timePlots > 0);
        } finally {
            page.close();
        }
    });
    await scenario(
        "FFT offscreen base layer caches static curves across hovers and invalidates on view/overlay changes",
        () => {
            const { page, w, el, requests, pointer, canvas, flushFrame } = spectrumPage();
            try {
                let mainDrawImages = 0;
                let mainLineTos = 0;
                let offscreenLineTos = 0;
                const origGetContext = w.HTMLCanvasElement.prototype.getContext;
                w.HTMLCanvasElement.prototype.getContext = function (kind) {
                    const ctx = origGetContext.call(this, kind);
                    if (kind !== "2d" || !ctx) return ctx;
                    const isMain = this === canvas;
                    return new Proxy(ctx, {
                        get(target, prop) {
                            if (prop === "drawImage" && isMain) {
                                return (...args) => {
                                    mainDrawImages++;
                                    return target[prop](...args);
                                };
                            }
                            if (prop === "lineTo") {
                                return (...args) => {
                                    if (isMain) mainLineTos++;
                                    else offscreenLineTos++;
                                    return target[prop](...args);
                                };
                            }
                            return target[prop];
                        }
                    });
                };
                page.send({
                    type: "watchList",
                    items: ["c0", "c1", "c2", "c3"].map((name, i) => ({
                        name,
                        type: "f32",
                        address: 0x20000000 + i * 4,
                        size: 4
                    }))
                });
                el("fftToggle").click();
                const series = ["c0", "c1", "c2", "c3"].map((name, i) =>
                    w.EmberProbeFftEngine.computeSeriesFft(
                        {
                            name,
                            item: { type: "f32" },
                            times: Float64Array.from({ length: 256 }, (_, k) => k),
                            values: Float64Array.from({ length: 256 }, (_, k) =>
                                Math.sin((2 * Math.PI * (i + 1) * k) / 32)
                            )
                        },
                        { window: "hann" }
                    )
                );
                page.send({ ...requests().at(-1), type: "chartFftResult", series });
                assert(mainLineTos > 400, "initial non-interactive paint draws directly to main canvas");
                assert.equal(offscreenLineTos, 0, "non-interactive frame skips offscreen base layer copy");
                assert.equal(mainDrawImages, 0, "non-interactive frame performs no offscreen blit");

                // First hover lazily builds the offscreen base layer; subsequent hovers reuse it with zero static redraw.
                mainLineTos = 0;
                pointer(canvas, "pointermove", 120, 90);
                flushFrame();
                assert(offscreenLineTos > 400, "first hover materializes offscreen base layer");
                assert.equal(mainDrawImages, 1, "first hover blits cached base layer once");
                const beforeHoverOffscreen = offscreenLineTos;
                mainLineTos = 0;
                for (let i = 1; i <= 4; i++) {
                    pointer(canvas, "pointermove", 120 + i * 35, 90);
                    flushFrame();
                }
                assert.equal(offscreenLineTos, beforeHoverOffscreen, "hover frames reuse cached base layer");
                assert.equal(mainDrawImages, 5, "each hover frame blits cached base layer");
                assert(mainLineTos <= 15, "hover draws only lightweight crosshair lines on main canvas");

                // Placing a marker while pointer is active invalidates and rebuilds the static base layer.
                pointer(canvas, "pointerdown", 180, 90);
                pointer(canvas, "pointerup", 180, 90);
                assert(offscreenLineTos > beforeHoverOffscreen, "marker placement rebuilds static base layer");
                const afterMarker = offscreenLineTos;

                // Toggling harmonics and showPeaks each invalidate the static base layer while hovering.
                el("fftHarmonics").click();
                assert(offscreenLineTos > afterMarker, "toggling harmonics rebuilds static base layer");
                const afterHarmonics = offscreenLineTos;
                el("fftShowPeaks").click();
                assert(offscreenLineTos > afterHarmonics, "toggling peaks rebuilds static base layer");
            } finally {
                page.close();
            }
        }
    );
    await scenario("FFT reports sampling limits, gaps, jitter and empty states", () => {
        const { page, w, el, requests, host, change } = spectrumPage(8);
        try {
            el("fftToggle").click();
            host.pump();
            assert.match(el("fftEmpty").textContent, /Too few/);
            const send = (fields) => page.send({ ...requests().at(-1), type: "chartFftResult", ...fields });
            const sample = w.EmberProbeFftEngine.computeSeriesFft({
                name: "tone",
                item: { type: "f64" },
                times: Float64Array.from({ length: 32 }, (_, i) => i),
                values: new Float64Array(32)
            });
            change("fftWindow", "rect");
            send({ series: [{ ...sample, gapCount: 1, resampled: true, truncated: true }], seriesLimitReached: true });
            assert.match(el("fftWarnings").textContent, /Resampled.*Gaps excluded.*Data limit.*first 8/);
            change("fftSource", "latest");
            send({ series: [{ ...sample, jitterRatio: 0.6, resampled: true, truncated: true }] });
            assert.match(el("fftWarnings").textContent, /High sampling jitter/);
            assert.doesNotMatch(el("fftWarnings").textContent, /Data limit/);
            change("fftWindow", "hann");
            send({ series: [{ name: "tone", status: "unsupportedType" }] });
            assert.match(el("fftEmpty").textContent, /Unsupported/);
            change("fftWindow", "blackman");
            send({ error: "failed" });
            assert.match(el("fftEmpty").textContent, /Could not calculate/);
        } finally {
            page.close();
        }
    });
    await scenario(
        "FFT UX: 2-click dblclick leaves no stray markers, unit/window/size keep X zoom without blank flash, and decay runs on timer",
        async () => {
            const { page, w, el, requests, host, pointer, canvas, clock, change, pick } = spectrumPage();
            try {
                el("fftToggle").click();
                host.pump();
                assert(el("fftMarkerHud").hidden);

                // Box-zoom X, then perform a real 2-click double-click sequence: both clicks + dblclick leave 0 markers.
                pointer(canvas, "pointerdown", 120, 40, { shiftKey: true });
                pointer(canvas, "pointermove", 320, 140, { shiftKey: true });
                pointer(canvas, "pointerup", 320, 140, { shiftKey: true });
                pointer(canvas, "pointermove", 64, 90);
                assert.doesNotMatch(el("fftTooltip").textContent, /f = 0 Hz/);

                pointer(canvas, "pointerdown", 180, 90);
                pointer(canvas, "pointerup", 180, 90);
                await clock.advance(60);
                pointer(canvas, "pointerdown", 180, 90);
                pointer(canvas, "pointerup", 180, 90);
                pointer(canvas, "dblclick", 180, 90);
                assert(el("fftMarkerHud").hidden, "2-click dblclick leaves zero stray markers");
                pointer(canvas, "pointermove", 64, 90);
                assert.match(el("fftTooltip").textContent, /f = 0 Hz/, "dblclick resets horizontal zoom");

                // Re-zoom X, then switch Y unit, window, FFT size, and Remove DC: X zoom is preserved and canvas never flashes blank.
                pointer(canvas, "pointerdown", 160, 40, { shiftKey: true });
                pointer(canvas, "pointermove", 360, 140, { shiftKey: true });
                pointer(canvas, "pointerup", 360, 140, { shiftKey: true });
                pick("fftYMode", "linear");
                pick("fftYMode", "rms");
                pointer(canvas, "pointermove", 64, 90);
                assert.doesNotMatch(el("fftTooltip").textContent, /f = 0 Hz/, "fftYMode preserves X zoom");

                change("fftWindow", "blackman");
                assert(el("fftEmpty").hidden, "switching window does not flash blank empty overlay");
                assert(w.chartState.analysisRange, "switching window keeps time-gate visible until reply");
                host.pump();
                pointer(canvas, "pointermove", 64, 90);
                assert.doesNotMatch(el("fftTooltip").textContent, /f = 0 Hz/, "fftWindow preserves X zoom");

                change("fftSize", "512");
                assert(el("fftEmpty").hidden, "switching FFT size does not flash blank empty overlay");
                host.pump();
                pointer(canvas, "pointermove", 64, 90);
                assert.doesNotMatch(el("fftTooltip").textContent, /f = 0 Hz/, "fftSize preserves X zoom");

                el("fftRemoveDc").click();
                assert(el("fftEmpty").hidden, "toggling Remove DC does not flash blank empty overlay");
                host.pump();
                pointer(canvas, "pointermove", 64, 90);
                assert.doesNotMatch(el("fftTooltip").textContent, /f = 0 Hz/, "fftRemoveDc preserves X zoom");

                // Peak hold decay mode ticks down automatically while idle without new FFT frames.
                pick("fftYMode", "linear");
                pointer(canvas, "dblclick", 100, 100);
                change("fftPeakHold", "decay");
                const makeFrame = (amp, min) => {
                    const magnitudes = new Float64Array(257);
                    magnitudes[32] = amp;
                    return {
                        name: "tone",
                        status: "ok",
                        fftSize: 512,
                        df: 1000 / 512,
                        nyquistHz: 500,
                        sampleRateHz: 1000,
                        sampleCount: 512,
                        window: "blackman",
                        removeDc: false,
                        magnitudes,
                        analysisRange: { min, max: min + 511 },
                        peaks: [{ bin: 32, freqHz: (32 * 1000) / 512, amplitude: amp }]
                    };
                };
                page.send({ type: "liveStatus", running: true, canRead: true });
                w.chartState.follow = true;
                w.chartState.x = { min: 1000, max: 1511 };
                w.notifyAnalysis("viewport");
                await clock.advance(50);
                page.send({ ...requests().at(-1), type: "chartFftResult", series: [makeFrame(10, 1000)] });
                await clock.advance(60);
                // Deliver a dropped live amplitude via a newer window, then pause sampling so idle decay runs on timer.
                w.chartState.x = { min: 1089, max: 1600 };
                w.notifyAnalysis("viewport");
                await clock.advance(50);
                page.send({ ...requests().at(-1), type: "chartFftResult", series: [makeFrame(0.5, 1089)] });
                page.send({ type: "liveStatus", running: false });
                pointer(canvas, "pointermove", 154, 90);
                const holdBefore = Number((el("fftTooltip").textContent.match(/Hold\s+([\d.]+)/) || [])[1]);
                assert(holdBefore > 5, `expected initial held peak > 5, got ${holdBefore}`);
                await clock.advance(1000);
                pointer(canvas, "pointermove", 154, 90);
                const holdAfter = Number((el("fftTooltip").textContent.match(/Hold\s+([\d.]+)/) || [])[1]);
                assert(holdAfter < holdBefore * 0.5, `expected idle decay ${holdAfter} < ${holdBefore * 0.5}`);
                await clock.advance(5000);
                pointer(canvas, "pointermove", 154, 90);
                const holdSettled = Number((el("fftTooltip").textContent.match(/Hold\s+([\d.]+)/) || [])[1]);
                assert(Math.abs(holdSettled - 0.5) < 0.05, `expected decay to settle at floor 0.5, got ${holdSettled}`);
            } finally {
                page.close();
            }
        }
    );
    await scenario(
        "Live-follow viewport FFT pins to live bounds, anchors displayed band smoothly, and timeline drag avoids drift",
        async () => {
            const { page, w, el, requests, host, clock } = spectrumPage(1500);
            try {
                page.send({ type: "liveStatus", running: true, canRead: true });
                w.chartState.follow = true;
                // Simulate smooth-follow display clock lagging 150 ms behind committed bounds.
                w.chartState.bounds = { min: 1000, max: 2499 };
                w.chartState.x = { min: 1000, max: 2349 };
                el("fftToggle").click();
                assert.equal(
                    requests().at(-1).range.max,
                    2499,
                    "live-follow viewport request extends max to bounds.max"
                );
                host.pump();
                assert(w.chartState.analysisRange.liveAnchored, "live-edge FFT result is marked liveAnchored");
                assert.equal(
                    w.chartState.analysisRange.max,
                    2499,
                    "ground-truth analysisRange keeps exact sample time"
                );
                const displayed = w.viewportController.displayHighlightRange(true);
                assert.equal(displayed.max, 2349, "displayed highlight anchors right edge to scrolling display clock");
                assert.equal(
                    displayed.max - displayed.min,
                    w.chartState.analysisRange.max - w.chartState.analysisRange.min,
                    "displayed highlight preserves exact FFT duration"
                );
                assert.strictEqual(
                    w.viewportController.displayHighlightRange(false),
                    w.chartState.analysisRange,
                    "paused/non-following display uses exact unshifted analysisRange"
                );

                // Dragging chartRangeFill captures bounds span at pointerdown and never flips follow mid-drag.
                const fill = el("chartRangeFill");
                const track = el("chartTimeline");
                Object.defineProperty(track, "getBoundingClientRect", {
                    value: () => ({ left: 0, top: 0, width: 100, height: 12, right: 100, bottom: 12 }),
                    configurable: true
                });
                fill.setPointerCapture = () => {};
                fill.hasPointerCapture = () => false;
                w.chartState.bounds = { min: 0, max: 10000 };
                w.chartState.x = { min: 8000, max: 10000 };
                w.chartState.follow = true;
                fill.dispatchEvent(new w.PointerEvent("pointerdown", { button: 0, pointerId: 1, clientX: 80 }));
                assert.strictEqual(w.chartState.follow, false);
                assert.strictEqual(w.analysisContext.isFollowing(), false);
                // Bounds double while dragging; 10% drag must still use startBoundsSpan (1000 ms), not 2000 ms.
                w.chartState.bounds = { min: 0, max: 20000 };
                fill.dispatchEvent(new w.PointerEvent("pointermove", { pointerId: 1, clientX: 70 }));
                assert.equal(w.chartState.x.min, 7000);
                assert.equal(w.chartState.x.max, 9000);
                assert.strictEqual(w.chartState.follow, false, "follow remains false throughout drag");
                // Move right up to the live edge: follow stays false during drag and commits true on pointerup.
                fill.dispatchEvent(new w.PointerEvent("pointermove", { pointerId: 1, clientX: 200 }));
                assert.strictEqual(w.chartState.follow, false, "edge snap during drag does not enable follow early");
                assert.strictEqual(w.analysisContext.isFollowing(), false);
                fill.dispatchEvent(new w.PointerEvent("pointerup", { pointerId: 1, clientX: 200 }));
                assert.strictEqual(w.chartState.timelineDrag, false);
                assert.strictEqual(w.chartState.follow, true, "releasing at right edge commits follow");
                assert(clock);
            } finally {
                page.close();
            }
        }
    );
    await scenario("Analysis subscribers receive chart changes and isolated snapshots", () => {
        const page = render(getLiveWatchContent({}, "en"));
        try {
            const { window: w } = page;
            const host = chartHistoryHost(page);
            const context = w.analysisContext;
            assert(Object.isFrozen(context));
            assert.strictEqual(context.getTimeRange(), null);
            assert.strictEqual(context.getBounds(), null);
            assert.throws(() => context.subscribe(null), /listener/);
            const reasons = [];
            const unsubscribe = context.subscribe((reason) => reasons.push(reason));
            page.send({ type: "watchList", items: [{ name: "a", type: "u32", address: 0x20000000, size: 4 }] });
            host.samples([
                { name: "a", value: 1, t: 1000 },
                { name: "a", value: 2, t: 2000 }
            ]);
            host.draw(120);
            context.getTimeRange().min = -1;
            context.getBounds().max = -1;
            context.getWatchItems()[0].name = "other";
            context.styleFor("a").color = "other";
            assert.equal(context.getTimeRange().min, w.chartState.x.min);
            assert.equal(context.getBounds().max, 2000);
            assert.equal(context.getWatchItems()[0].name, "a");
            assert.notEqual(context.styleFor("a").color, "other");
            w.chartAction("gain", { name: "a", gain: 2 });
            assert.equal(context.getGain("a"), 2);
            w.toggleCurve("a");
            assert.equal(context.getHistoryConfig().names.length, 0);
            w.clearHistory();
            for (const reason of ["config", "historyStatus", "viewport", "gain", "visibility", "reset", "clear"])
                assert(reasons.includes(reason), reason);
            unsubscribe();
            reasons.length = 0;
            w.toggleCurve("a");
            assert.deepStrictEqual(reasons, []);
        } finally {
            page.close();
        }
    });
    await scenario("Displayed point count excludes history prefetched outside the viewport", () => {
        const page = render(getLiveWatchContent({}, "en"));
        try {
            const { window: w, document } = page;
            const host = chartHistoryHost(page);
            page.send({ type: "watchList", items: [{ name: "a", type: "u32", address: 0x20000000, size: 4 }] });
            host.samples(Array.from({ length: 61 }, (_, i) => ({ name: "a", value: i, t: 1000 + 1000 * i })));
            host.draw(120);
            w.chartState.follow = false;
            w.chartState.x = { min: 31000, max: 41000 };
            host.draw(300);
            host.draw(1400);
            assert.equal(w.eval("state").remoteHistory.view.series[0].visibleCount, 31);
            assert.equal(document.getElementById("points").textContent, "11 displayed points");
        } finally {
            page.close();
        }
    });
    await scenario("Float64 ULP followY convergence and frozen autoY curve visibility/gain refit", () => {
        const page = render(getLiveWatchContent({}, "en"));
        try {
            const { window: w } = page;
            const host = chartHistoryHost(page);
            const state = {
                y: { min: 1e9 - 1e-4, max: 1e9 + 2e-4 },
                fitHold: null,
                fitRequested: false,
                yFitMotion: null
            };
            const target = { min: 1e9 - 8e-6, max: 1e9 + 1.08e-4 };
            const visible = { min: 1e9, max: 1e9 + 1e-4 };
            for (let i = 1; i <= 120; i++) {
                state.y = w.VP.followY(state, target, visible, i * 16);
            }
            assert.strictEqual(state.yFitMotion.pending, false, "followY converges instead of stalling at <0.5 ULP");

            page.send({
                type: "watchList",
                items: [
                    { name: "small", type: "f32", address: 0x20000000, size: 4 },
                    { name: "large", type: "f32", address: 0x20000004, size: 4 }
                ]
            });
            w.eval("state").hidden.large = true;
            host.samples([
                { name: "small", value: 1, t: 1000 },
                { name: "small", value: 2, t: 2000 },
                { name: "large", value: 500, t: 1000 },
                { name: "large", value: 1000, t: 2000 }
            ]);
            w.viewportController.fit("fill", true);
            host.draw(100);
            assert.ok(w.chartState.y.max < 10);
            w.freezeChart();
            host.pump();
            host.draw(120);
            assert.ok(w.chartState.heldFitX, "freezing holds current axes");
            w.toggleCurve("large");
            host.draw(140);
            assert.ok(w.chartState.y.max >= 1000, "revealing a hidden curve while frozen refits auto Y");
        } finally {
            page.close();
        }
    });
    await scenario("Toolbar controls, accessibility and overlap", controls);
    await scenario("Active curve allocation, expanded styles, visibility and overrides", activeStyles);
    await scenario("Curve identity, inspection, snapshots and interaction", experience);
    await scenario("Jitter bands and envelopes", jitter);
    await scenario("Per-variable number bases, exact values and persistence", numberBases);
    await scenario("Temporary display gain, controls, raw history, normalized geometry and lifecycle", temporaryGain);
    await scenario("Rendering, viewport and empty states", presentation);
    await scenario("Translation geometry, exact axes, gaps, smooth follow and adaptive frame cadence", smoothRender);
    await scenario("Zoom gesture, follow, sparse segment and time-label regressions", zoomRegressions);
    await scenario("Viewport arithmetic", viewportArithmetic);
    await scenario("Y fit modes, automatic stability, keyboard menu and view undo", fitAndUndo);
    await scenario("Hiding a curve immediately refits automatic raw Y but preserves manual Y", async () => {
        const clock = new FakeClock();
        const page = render(
            getLiveWatchContent({}, "en"),
            {},
            {
                clock,
                beforeParse(window) {
                    window.performance.now = clock.now;
                }
            }
        );
        try {
            const { window: w, document } = page;
            const { chartState: chart } = w;
            const host = chartHistoryHost(page);
            const toggleLarge = () => document.querySelector('[data-reorder-key="large"] .curve-toggle').click();
            page.send({
                type: "watchList",
                items: [
                    { name: "small", type: "f32", address: 0x20000000, size: 4 },
                    { name: "large", type: "f32", address: 0x20000004, size: 4 }
                ]
            });
            page.send({ type: "liveStatus", running: true });
            host.samples([
                { name: "small", value: 1, t: 1000 },
                { name: "small", value: 2, t: 2000 },
                { name: "large", value: 1e6, t: 1000 },
                { name: "large", value: 2e6, t: 2000 }
            ]);
            host.draw(clock.now());
            assert.ok(chart.smoothFollowing);
            assert.ok(chart.y.max > 2e6);
            const x = { ...chart.x };

            toggleLarge();
            await clock.advance(16);
            w.draw(clock.now());
            assert.deepStrictEqual({ ...chart.y }, { min: 0.92, max: 2.08 }, "refit before the next history reply");
            assert.deepStrictEqual({ ...chart.x }, x);
            assert.equal(chart.autoY, true);

            host.pump();
            toggleLarge();
            host.draw(clock.now());
            w.viewportController.fit("fill", false);
            host.draw(clock.now());
            const manualY = { ...chart.y };
            assert.ok(manualY.max > 2e6);

            toggleLarge();
            await clock.advance(16);
            w.draw(clock.now());
            assert.deepStrictEqual({ ...chart.y }, manualY);
            assert.equal(chart.autoY, false);
        } finally {
            page.close();
        }
    });
    await scenario("Timeline split-button short/long left/right gestures and cancellation", fitButtonGestures);
    await scenario("Drag, overscan, overview, atomic follow, revision throttling and memoization", viewportRequests);
    await scenario(
        "Remote viewports, silent history, stale replies, freeze, clear races and raw export",
        remoteHistory
    );
    await scenario("VP.timeTick formats ranges and animation frames cache canvas size and theme style", () => {
        const two = (n) => String(n).padStart(2, "0");
        const sampleMs = 1700000000123.456;
        const d = new Date(sampleMs);
        const hhmmss = `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
        const mmss = `${two(d.getMinutes())}:${two(d.getSeconds())}`;
        assert.strictEqual(VP.timeTick(sampleMs, 3600000), hhmmss);
        assert.strictEqual(VP.timeTick(sampleMs, 5000), mmss);
        assert.strictEqual(VP.timeTick(sampleMs, 1000), `${mmss}.123`);
        assert.strictEqual(VP.timeTick(sampleMs, 2), `${mmss}.123456`);

        const page = render(getLiveWatchContent({}, "en"));
        try {
            const w = page.window;
            let widthReads = 0,
                styleReads = 0;
            let currentWidth = 800;
            Object.defineProperties(w.canvas, {
                clientWidth: { get: () => (++widthReads, currentWidth) },
                clientHeight: { value: 400 }
            });
            const origGetStyle = w.getComputedStyle;
            w.getComputedStyle = (el) => {
                if (el === w.document.body) styleReads++;
                return origGetStyle.call(w, el);
            };
            page.send({ type: "watchList", items: [{ name: "a", type: "f32", address: 0x20000000, size: 4 }] });
            page.send({
                type: "chartHistoryStatus",
                historyRevision: w.historyRevision,
                revision: 1,
                bounds: { min: 0, max: 1000 }
            });
            w.syncTimeBounds();
            w.draw(100);
            const afterFirstWidth = widthReads;
            const afterFirstStyle = styleReads;
            for (let f = 1; f <= 10; f++) {
                w.eval("state").dirty = true;
                w.draw(100 + f * 80);
            }
            assert.strictEqual(widthReads, afterFirstWidth, "cached canvasSize avoids per-frame layout reads");
            assert.strictEqual(styleReads, afterFirstStyle, "cached themeStyle avoids per-frame getComputedStyle");
            currentWidth = 900;
            w.dispatchEvent(new w.Event("resize"));
            w.document.body.classList.add("vscode-light");
            w.eval("state").dirty = true;
            w.draw(2000);
            assert.ok(widthReads > afterFirstWidth, "resize invalidates cached canvas dimensions");
            assert.ok(styleReads > afterFirstStyle, "body class mutation invalidates cached theme style");
            assert.strictEqual(w.viewportController.canvasSize().w, 900);
            page.assertHealthy();
        } finally {
            page.close();
        }
    });
    await scenario(
        "Automatic Y fitting recovers after timeout recovery, disconnect/reconnect gaps, and empty frames",
        async () => {
            // Direct commitFollowClock outage resync vs. normal startup / fast data jumps.
            const initialClock = VP.commitFollowClock(null, { min: 1000, max: 11000 }, 10920, 10000, "k", 100);
            assert.strictEqual(initialClock.time, 10920);
            assert.strictEqual(
                VP.commitFollowClock(null, { min: 1000, max: 16000 }, 10920, 10000, "k", 180).time,
                10920,
                "new clock without resync preserves initial headroom"
            );
            const fastJumpClock = VP.commitFollowClock(initialClock, { min: 1000, max: 16000 }, 10920, 10000, "k", 180);
            assert.strictEqual(
                fastJumpClock.time,
                10920,
                "a data jump within 80 ms wall time preserves smooth headroom"
            );
            const outageClock = VP.commitFollowClock(
                { ...initialClock, committedAt: 100, time: 10920, dataMax: 11000 },
                { min: 1000, max: 26000 },
                10920,
                10000,
                "k",
                1100
            );
            assert.strictEqual(outageClock.time, 26000, "outages >= 1 s resync the display clock to the new boundary");
            assert.strictEqual(outageClock.interval, 45);
            assert.strictEqual(outageClock.peakInterval, 60);
            const reconnectClock = VP.commitFollowClock(null, { min: 1000, max: 26000 }, 10920, 10000, "k", 1500, true);
            assert.strictEqual(reconnectClock.time, 26000, "new clock after a >1 s gap starts at bounds.max");

            // Wireless/USB timeout recovery (running stays true, recoveringSampling toggles) and hard disconnect/reconnect.
            const clock = new FakeClock();
            const page = render(
                getLiveWatchContent({}, "en"),
                {},
                {
                    clock,
                    beforeParse(window) {
                        window.performance.now = () => clock.now();
                    }
                }
            );
            try {
                const { window: w, document: doc } = page;
                const host = chartHistoryHost(page);
                const chart = w.chartState;
                page.send({ type: "watchList", items: [{ name: "a", type: "u32", address: 0x20000000, size: 4 }] });
                page.send({ type: "liveStatus", running: true });
                w.applyWindowPreset("10");
                for (let t = 1000; t <= 11000; t += 100) {
                    host.samples([{ name: "a", value: 100, t }]);
                    await clock.advance(100);
                    host.draw(clock.now());
                }
                page.send({
                    type: "liveStatus",
                    running: true,
                    recoveringSampling: true,
                    canRead: false,
                    key: "live.samplingReconnecting"
                });
                assert.strictEqual(chart.followClock, null, "recovery pauses smooth following");
                assert.ok(chart.heldFitX, "recovery holds current axes while disconnected");
                host.store.markGap("panel");
                await clock.advance(15000);
                page.send({
                    type: "liveStatus",
                    running: true,
                    recoveringSampling: false,
                    canRead: true,
                    key: "sb.sampling"
                });
                for (let t = 26000; t <= 27000; t += 100) {
                    host.samples([{ name: "a", value: 5000 + (t - 26000) / 20, t }]);
                    await clock.advance(100);
                    host.draw(clock.now());
                }
                assert.ok(chart.bounds.max - chart.x.max < 500, "viewport snaps to live post-recovery data");
                assert.ok(doc.getElementById("chartEmpty").classList.contains("hidden"));
                assert.strictEqual(doc.getElementById("chartFit").disabled, false);
                assert.ok(
                    chart.y.min >= 4700 && chart.y.min <= 5000 && chart.y.max >= 5040,
                    "auto Y adapts to post-recovery signal range"
                );

                // Hard disconnect followed by quick reconnect within < 1 s wall time across a 15 s data gap.
                page.send({ type: "liveStatus", running: false, error: true, key: "live.connectionClosed" });
                await clock.advance(200);
                host.draw(clock.now());
                page.send({ type: "liveStatus", running: true, key: "sb.sampling" });
                host.store.markGap("panel");
                await clock.advance(500);
                for (let t = 42000; t <= 43000; t += 100) {
                    host.samples([{ name: "a", value: 9000 + (t - 42000) / 20, t }]);
                    await clock.advance(100);
                    host.draw(clock.now());
                }
                assert.ok(chart.bounds.max - chart.x.max < 500, "reconnect snaps past the 15 s sample gap");
                assert.ok(
                    chart.y.min >= 8500 && chart.y.min <= 9000 && chart.y.max >= 9040,
                    "auto Y adapts after hard disconnect/reconnect"
                );
                await clock.advance(1000);
                host.draw(clock.now());
                assert.ok(chart.y.min >= 8950 && chart.y.max <= 9100, "auto Y finishes contracting after hold window");

                // Empty rangeStats cached during smoothFollowing is invalidated as soon as finite data arrives.
                chart.smoothFollowing = true;
                chart.smoothCommit = 99;
                chart.rangeStats = {
                    key: 99,
                    source: [],
                    norm: false,
                    origin: null,
                    total: 0,
                    vMin: Infinity,
                    vMax: -Infinity,
                    ranges: new Map()
                };
                const emptyRangeEl = doc.createElement("span");
                const emptyPointsEl = doc.createElement("span");
                const emptyNoticeEl = doc.createElement("div");
                paint({
                    canvas: { clientWidth: 400, clientHeight: 200, width: 400, height: 200 },
                    ctx: {
                        setTransform() {},
                        clearRect() {},
                        save() {},
                        restore() {},
                        beginPath() {},
                        rect() {},
                        clip() {},
                        moveTo() {},
                        lineTo() {},
                        stroke() {},
                        fill() {},
                        arc() {},
                        setLineDash() {},
                        fillText() {},
                        measureText: () => ({ width: 20 })
                    },
                    chartState: chart,
                    norm: false,
                    series: [
                        {
                            item: { name: "a" },
                            idx: 0,
                            arr: [
                                { t: chart.x.min + 100, v: 1234 },
                                { t: chart.x.max - 100, v: 1244 }
                            ]
                        }
                    ],
                    hasBounds: true,
                    pixelRatio: 1,
                    style: { fontFamily: "sans-serif", getPropertyValue: () => "" },
                    elements: { chartEmpty: emptyNoticeEl, points: emptyPointsEl, range: emptyRangeEl },
                    VP,
                    padRange: VP.padRange,
                    fmtNum: String,
                    colorFor: () => "#1684c5",
                    formatChartTime: String,
                    t: String,
                    now: clock.now(),
                    smoothY: true,
                    width: 400,
                    height: 200
                });
                assert.ok(Number.isFinite(chart.rangeStats.vMin), "non-finite cached rangeStats refreshes immediately");
                assert.ok(chart.y.min <= 1234 && chart.y.max >= 1244);
                page.assertHealthy();
            } finally {
                page.close();
            }
        }
    );
    await scenario(
        "FFT P1/UX: marker readout bar, active mode chips, pooled tooltip, Ctrl+Z undo, Shift cursor, peak clicks, copy and RBW/jitter info",
        async () => {
            const { page, w, el, requests, pointer, canvas, clock, change, pick, flushFrame } = spectrumPage(256);
            try {
                const copied = [];
                Object.defineProperty(w.navigator, "clipboard", {
                    configurable: true,
                    value: {
                        writeText: (text) => {
                            copied.push(text);
                            return Promise.resolve();
                        }
                    }
                });
                page.send({
                    type: "watchList",
                    items: [
                        { name: "chA", type: "f32", address: 0x20000000, size: 4 },
                        { name: "chB", type: "f32", address: 0x20000004, size: 4 }
                    ]
                });
                el("fftToggle").click();
                assert.strictEqual(
                    el("fftMarkerHud").parentElement,
                    el("fftSummary").parentElement,
                    "marker readings share the summary bar outside the plot"
                );
                assert(!el("fftStage").contains(el("fftMarkerHud")));
                assert(el("fftActiveChips").hidden, "active mode chips stay hidden for default settings");

                const mkSeries = (name, freqDiv, amp, extra = {}) => {
                    const base = w.EmberProbeFftEngine.computeSeriesFft(
                        {
                            name,
                            item: { type: "f32" },
                            times: Float64Array.from({ length: 256 }, (_, k) => k),
                            values: Float64Array.from(
                                { length: 256 },
                                (_, k) =>
                                    amp * Math.sin((2 * Math.PI * k) / freqDiv) +
                                    0.35 * amp * Math.sin((2 * Math.PI * k) / (freqDiv / 2))
                            )
                        },
                        { fftSize: 512, window: "hann" }
                    );
                    return { ...base, ...extra };
                };
                const sA = mkSeries("chA", 16, 4, { resampled: true, jitterRatio: 0.084, gapCount: 1 });
                const sB = mkSeries("chB", 8, 2);
                page.send({ ...requests().at(-1), type: "chartFftResult", series: [sA, sB] });

                // Summary tooltip carries Rayleigh RBW (zero-padded 256/512) and ENBW; warnings carry jitter % & channel name.
                assert.match(el("fftSummary").title, /RBW 3\.906 Hz/);
                assert.match(el("fftSummary").title, /ENBW 1\.50 bins/);
                assert.match(el("fftWarnings").textContent, /Resampled \(jitter 8\.4% · chA\)/);
                assert.match(el("fftWarnings").textContent, /Gaps excluded.*chA/);

                // Hover tooltip pools DOM row elements across pointer moves instead of recreating them.
                pointer(canvas, "pointermove", 150, 100);
                flushFrame();
                const firstTipRow = el("fftTooltip").querySelector(".fft-tooltip-row");
                assert(firstTipRow, "tooltip renders rows");
                pointer(canvas, "pointermove", 260, 100);
                flushFrame();
                assert.strictEqual(
                    el("fftTooltip").querySelector(".fft-tooltip-row"),
                    firstTipRow,
                    "tooltip reuses pooled row DOM nodes"
                );

                // Shift key immediately refreshes hover cursor without moving pointer.
                assert.strictEqual(canvas.style.cursor, "crosshair");
                page.document.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
                assert.strictEqual(canvas.style.cursor, "zoom-in");
                page.document.dispatchEvent(new w.KeyboardEvent("keyup", { key: "Shift", bubbles: true }));
                assert.strictEqual(canvas.style.cursor, "crosshair");

                // Active mode chips appear for Hold/Decay, Averaging, Latest and toggle modes on click.
                change("fftPeakHold", "decay");
                change("fftAverage", "8");
                change("fftSource", "latest");
                assert(!el("fftActiveChips").hidden);
                assert(el("fftActiveChips").querySelector('[data-chip="hold"]'));
                assert(el("fftActiveChips").querySelector('[data-chip="avg"]'));
                assert(el("fftActiveChips").querySelector('[data-chip="source"]'));
                el("fftActiveChips").querySelector('[data-chip="source"]').click();
                assert.strictEqual(el("fftSource").value, "viewport");
                el("fftActiveChips").querySelector('[data-chip="avg"]').click();
                assert.strictEqual(el("fftAverage").value, "1");
                el("fftActiveChips").querySelector('[data-chip="hold"]').click();
                assert.strictEqual(el("fftPeakHold").value, "off");
                assert(el("fftActiveChips").hidden, "chips hide again once all modes return to default");

                // Hovering sidebar variable card keeps cached coords without rebuilding renderCache.
                page.send({ ...requests().at(-1), type: "chartFftResult", series: [sA, sB] });
                w.notifyAnalysis("hover", "chB");
                flushFrame();
                assert.strictEqual(el("fftFocusBtn").querySelector(".fft-focus-name").textContent, "chB");
                w.notifyAnalysis("hover", null);
                flushFrame();

                // Ctrl+Z undoes box-zoom and Reset cleanly.
                el("fftSnapPeak").click();
                pointer(canvas, "pointerdown", 140, 40, { shiftKey: true });
                pointer(canvas, "pointermove", 340, 140, { shiftKey: true });
                pointer(canvas, "pointerup", 340, 140, { shiftKey: true });
                pointer(canvas, "pointermove", 64, 90);
                assert.doesNotMatch(el("fftTooltip").textContent, /f = 0 Hz/, "box-zoom narrows X range");
                canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "r" }));
                pointer(canvas, "pointermove", 64, 90);
                assert.match(el("fftTooltip").textContent, /f = 0 Hz/, "reset restores full range");
                canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "z", ctrlKey: true, cancelable: true }));
                pointer(canvas, "pointermove", 64, 90);
                assert.doesNotMatch(el("fftTooltip").textContent, /f = 0 Hz/, "Ctrl+Z restores pre-reset zoom");
                canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "z", ctrlKey: true, cancelable: true }));
                pointer(canvas, "pointermove", 64, 90);
                assert.match(el("fftTooltip").textContent, /f = 0 Hz/, "second Ctrl+Z restores initial full range");
                el("fftSnapPeak").click();

                // Keys 1 / Shift+2 jump M1 & M2 to P1 & P2; clicking copy button and C copies formatted report.
                canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "1", code: "Digit1", cancelable: true }));
                assert(!el("fftMarkerHud").hidden);
                assert.match(el("fftMarkerHud").textContent, /M1 62\.5 Hz/);
                canvas.dispatchEvent(
                    new w.KeyboardEvent("keydown", { key: "@", code: "Digit2", shiftKey: true, cancelable: true })
                );
                assert.match(el("fftMarkerHud").textContent, /M1 62\.5 Hz.*M2 125 Hz/);
                const copyBtn = el("fftMarkerHud").querySelector(".fft-marker-copy");
                assert(copyBtn, "marker HUD exposes copy report button");
                copyBtn.click();
                assert.strictEqual(copied.length, 1);
                assert.match(copied[0], /M1 62\.5 Hz/);
                assert.match(copied[0], /M2 125 Hz/);
                assert.strictEqual(copyBtn.dataset.copied, "true");
                await clock.advance(1300);
                assert.strictEqual(copyBtn.dataset.copied, undefined);
                // Pressing C on focused canvas also copies the measurement report.
                canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "c", cancelable: true }));
                assert.strictEqual(copied.length, 2);

                // Log-scale 3rd click moves the visually nearest marker in log10 space.
                pick("fftXScale", "log");
                const wideMags = new Float64Array(1001);
                wideMags[10] = 2;
                wideMags[200] = 1;
                wideMags[1000] = 3;
                const wide = {
                    name: "chA",
                    status: "ok",
                    fftSize: 2000,
                    df: 1,
                    nyquistHz: 1000,
                    sampleRateHz: 2000,
                    sampleCount: 2000,
                    window: "hann",
                    removeDc: true,
                    magnitudes: wideMags,
                    analysisRange: { min: 0, max: 1999 },
                    peaks: [{ bin: 1000, freqHz: 1000, amplitude: 3 }]
                };
                page.send({ ...requests().at(-1), type: "chartFftResult", series: [wide] });
                el("fftMarkerHud").querySelector(".fft-marker-clear")?.click();
                // Place M1 at 10 Hz (x = padL + pw/3) and M2 at 1000 Hz (x = padL + pw), then click 200 Hz.
                const xForLog = (hz) => 64 + ((Math.log10(hz) - 0) / 3) * (802 - 64 - 18);
                pointer(canvas, "pointerdown", xForLog(10), 100);
                pointer(canvas, "pointerup", xForLog(10), 100);
                await clock.advance(500);
                pointer(canvas, "pointerdown", xForLog(1000), 100);
                pointer(canvas, "pointerup", xForLog(1000), 100);
                await clock.advance(500);
                pointer(canvas, "pointerdown", xForLog(200), 100);
                pointer(canvas, "pointerup", xForLog(200), 100);
                assert.match(
                    el("fftMarkerHud").textContent,
                    /M1 10 Hz.*M2 200 Hz/,
                    "log click replaces visually closer M2"
                );

                page.assertHealthy();
            } finally {
                page.close();
            }
        }
    );

    await scenario(
        "FFT supports Blackman-Harris, dBc/PSD units, dynamic dB floor on weak signals, and static Welch averaging",
        async () => {
            const copied = [];
            const { page, host, el, change, pick, pointer, requests, w, clock, flushFrame } = spectrumPage(256);
            w.navigator.clipboard = { writeText: (text) => copied.push(text) };
            try {
                // Clear initial samples via UI and inject 4096 uniform 1 kHz samples (125 Hz amp 2 + 250 Hz -20 dB).
                el("clear").click();
                host.pump();
                const list = [];
                for (let i = 0; i < 4096; i++) {
                    const t = 2000 + i;
                    const value =
                        2 * Math.sin((2 * Math.PI * 125 * i) / 1000) + 0.2 * Math.sin((2 * Math.PI * 250 * i) / 1000);
                    list.push({ name: "tone", value, t });
                }
                host.samples(list);
                host.draw(200);
                el("fftToggle").click();
                host.pump();

                // Blackman-Harris window option dispatches and computes cleanly.
                change("fftWindow", "blackmanharris");
                host.pump();
                assert.strictEqual(requests().at(-1).options.window, "blackmanharris");
                assert.match(el("fftSummary").title, /ENBW 2\.00 bins/);

                // dBc mode normalizes P1 to 0 dBc and 2nd harmonic to -20 dBc in marker HUD, tooltip, and copied report.
                const canvas = el("fftCanvas");
                pick("fftYMode", "dbc");
                assert.strictEqual(
                    el("fftYMode").querySelector('button[data-value="dbc"]').getAttribute("aria-pressed"),
                    "true"
                );
                canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "1", code: "Digit1", cancelable: true }));
                canvas.dispatchEvent(
                    new w.KeyboardEvent("keydown", { key: "@", code: "Digit2", shiftKey: true, cancelable: true })
                );
                assert.match(el("fftMarkerHud").textContent, /M1 125 Hz · 0 dBc/);
                assert.match(el("fftMarkerHud").textContent, /M2 250 Hz · -20 dBc/);
                assert.match(el("fftMarkerHud").textContent, /Δ -20 dB/);
                pointer(canvas, "pointermove", 64 + ((802 - 64 - 18) * 125) / 500, 100);
                flushFrame();
                assert.match(el("fftTooltip").textContent, /0 dBc/);
                canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "c", cancelable: true }));
                assert.match(copied.at(-1), /0 dBc/);
                assert.match(copied.at(-1), /-20 dBc/);

                // PSD mode switches unit to dB/Hz in tooltip, marker HUD, and copied report.
                pick("fftYMode", "psd");
                assert.match(el("fftMarkerHud").textContent, /dB\/Hz/);
                pointer(canvas, "pointermove", 72 + ((802 - 72 - 18) * 125) / 500, 100);
                flushFrame();
                assert.match(el("fftTooltip").textContent, /dB\/Hz/);
                canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "c", cancelable: true }));
                assert.match(copied.at(-1), /dB\/Hz/);

                // Persisting and restoring dBc / PSD yMode works cleanly.
                const restored = spectrumPage(256, page.getState());
                try {
                    assert.strictEqual(
                        restored.el("fftYMode").querySelector('button[data-value="psd"]').getAttribute("aria-pressed"),
                        "true"
                    );
                } finally {
                    restored.page.close();
                }

                // Only explicit opt-in enables static Welch, even at a fixed size.
                pick("fftYMode", "db");
                change("fftSize", "512");
                host.pump();
                change("fftAverage", "8");
                host.pump();
                assert.strictEqual(requests().at(-1).options.welch, undefined);
                assert.match(el("fftSummary").textContent, /512\/512/);
                el("fftWelch").click();
                host.pump();
                assert.strictEqual(page.getState().fft.staticWelch, true);
                assert.match(el("fftActiveChips").textContent, /Welch 15×/);
                const welchReq = requests().at(-1);
                assert.strictEqual(welchReq.options.welch, true);
                assert.strictEqual(welchReq.options.welchTarget, 8);
                assert.match(el("fftSummary").title, /Welch 15×/);
                assert.match(el("fftSummary").textContent, /4096\/512/);
                // Disabling Averaging via chip clears welch and returns to single-window 512/512.
                el("fftActiveChips").querySelector('[data-chip="avg"]').click();
                host.pump();
                assert.strictEqual(requests().at(-1).options.welch, undefined);
                assert(el("fftWelch").disabled && !el("fftWelch").checked);
                assert.doesNotMatch(el("fftSummary").title, /Welch/);
                assert.match(el("fftSummary").textContent, /512\/512/);

                // Weak 1e-4 (-80 dB) signal extends the dynamic dB floor below -120 dB instead of clipping.
                el("clear").click();
                host.pump();
                const weak = [];
                for (let i = 0; i < 512; i++) {
                    weak.push({ name: "tone", value: 1e-4 * Math.sin((2 * Math.PI * 125 * i) / 1000), t: 7000 + i });
                }
                host.samples(weak);
                host.draw(300);
                await clock.advance(200);
                host.pump();
                assert(!el("fftEmpty").hidden === false, "weak-signal FFT rendered cleanly");
                canvas.dispatchEvent(new w.KeyboardEvent("keydown", { key: "1", code: "Digit1", cancelable: true }));
                assert(!el("fftMarkerHud").hidden);
                assert.match(el("fftMarkerHud").textContent, /M1 125 Hz · -80 dB/);
                pointer(canvas, "pointermove", 64 + ((802 - 64 - 18) * 10) / 500, 100);
                flushFrame();
                // Far-away floor bins sit below -120 dB (dynamically lowered to -200 dB) rather than clamped at -120 dB.
                const tipText = el("fftTooltip").textContent;
                const dbMatch = tipText.match(/(-?\d+(?:\.\d+)?)\s*dB/);
                assert(dbMatch && Number(dbMatch[1]) < -120, "weak signal floor extends below -120 dB: " + tipText);

                page.assertHealthy();
            } finally {
                page.close();
            }
        }
    );
    console.log("Chart page controls, rendering, viewport and remote history tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
