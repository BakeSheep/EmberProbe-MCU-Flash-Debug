"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { render } = require("./helpers/render-webview");
const { getModernWebviewContent } = require("../src/modernView");
const { getLiveWatchContent } = require("../src/liveWatchView");

async function checkDisplay(html, listType, sampleType, selector) {
    const clock = new FakeClock();
    const view = render(html, {}, { keepStyles: true, clock });
    try {
        view.send({ type: listType, items: [{ name: "counter", type: "u32", address: 536870912 }] });
        view.send({ type: sampleType, samples: [{ name: "counter", value: 9, valueText: "9", t: 1000 }] });
        const cell = view.document.querySelector(selector);
        const style = view.window.getComputedStyle(cell);
        const root = view.window.getComputedStyle(view.document.documentElement);
        assert.match(root.getPropertyValue("--ep-mono"), /^"EmberProbe Source Code Pro",/);
        assert.strictEqual(style.fontFamily, "var(--ep-mono)");
        assert.strictEqual(style.fontSize, "19.8px");
        assert.strictEqual(style.fontWeight, "650");
        assert.strictEqual(style.lineHeight, "24px");
        assert.strictEqual(style.fontVariantNumeric, "tabular-nums");
        assert.strictEqual(style.fontVariantLigatures, "none");
        assert.strictEqual(style.textAlign, "right");
        const columns = () => view.window.getComputedStyle(cell.parentElement).gridTemplateColumns;
        const layout = columns();
        assert.ok(layout.includes("var(--ep-watch-columns)"));
        assert.match(root.getPropertyValue("--ep-watch-columns"), /minmax\(0,\s*max-content\)$/);
        assert.strictEqual(cell.textContent, "9");
        await clock.advance(5);
        view.send({ type: sampleType, samples: [{ name: "counter", value: 100000, valueText: "100000", t: 1005 }] });
        assert.strictEqual(cell.textContent, "9", "frequent samples should not repaint the value on every message");
        await clock.advance((listType === "watchList" ? 50 : 100) - 5);
        assert.strictEqual(cell.textContent, "100000", "the display should catch up to the latest sample");
        assert.strictEqual(columns(), layout);
        assert.strictEqual(cell.title, "100000", "the complete value should remain available when the column clips it");
        view.assertHealthy();
    } finally {
        view.close();
    }
}

(async () => {
    await scenario("Sidebar right-aligns monospaced samples without a fixed width cap", () =>
        checkDisplay(getModernWebviewContent({}, "en"), "sidebarWatchList", "liveSample", ".value-number")
    );
    await scenario("Live Watch right-aligns monospaced samples without a fixed width cap", () =>
        checkDisplay(getLiveWatchContent({ frequencyHz: 200 }, "en"), "watchList", "chartValues", ".var-value")
    );
    console.log("Live value display tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
