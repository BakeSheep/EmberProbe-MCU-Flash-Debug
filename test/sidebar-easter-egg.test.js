"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { render } = require("./helpers/render-webview");
const { FakeClock } = require("./helpers/fake-clock");
const { createProvider } = require("./helpers/load-provider");
const { getModernWebviewContent } = require("../src/modernView");
const {
    TRIPLE_CLICK_WINDOW_MS,
    WAVE_Y_RATIOS,
    normalizeVersion,
    resolveEasterEgg
} = require("../src/webview/sidebar/easterEgg");

function clickVersion(page, options = {}) {
    const badge = page.document.querySelector(".toolbar .build-version");
    assert.ok(badge, "version badge exists in the toolbar");
    const init = { bubbles: true, cancelable: true, button: 0, ...options };
    badge.dispatchEvent(new page.window.MouseEvent("click", init));
    page.assertHealthy();
}

function attachFrameSpy(window) {
    const callbacks = [];
    const cancelled = [];
    let nextId = 0;
    window.requestAnimationFrame = (fn) => {
        const id = ++nextId;
        callbacks.push({ id, fn });
        return id;
    };
    window.cancelAnimationFrame = (id) => {
        cancelled.push(id);
    };
    return {
        callbacks,
        cancelled,
        step(timestamp) {
            const pending = callbacks.splice(0, callbacks.length);
            for (const entry of pending) {
                if (!cancelled.includes(entry.id)) entry.fn(timestamp);
            }
            return pending.length;
        }
    };
}

scenario("Version normalization and registry match only 0.9.5", () => {
    assert.strictEqual(normalizeVersion("0.9.5"), "0.9.5");
    assert.strictEqual(normalizeVersion("v0.9.5"), "0.9.5");
    assert.strictEqual(normalizeVersion("v0.9.5 beta"), "0.9.5");
    assert.strictEqual(resolveEasterEgg("0.9.5")?.id, "downloads-10k");
    assert.strictEqual(resolveEasterEgg("v0.9.5")?.id, "downloads-10k");
    assert.strictEqual(resolveEasterEgg("v0.9.5 beta")?.id, "downloads-10k");

    for (const version of ["0.9.4", "0.9.6", "0.9.5-rc.1", "0.9.50", "1.0.0", "", null, undefined, "toString"]) {
        assert.strictEqual(resolveEasterEgg(version), null, `version ${String(version)} must not unlock an egg`);
    }

    for (const [wave, ratio] of Object.entries(WAVE_Y_RATIOS)) {
        assert.ok(ratio >= 0.7 && ratio <= 0.9, `wave ${wave} yRatio (${ratio}) launches from the lower viewport`);
    }
});

(async () => {
    await scenario("Triple-click on 0.9.5 clears the sidebar, fires side ribbons, and exits cleanly", async () => {
        for (const [version, label] of [
            ["0.9.5", "v0.9.5"],
            ["0.9.5", "v0.9.5 beta"]
        ]) {
            const clock = new FakeClock();
            let raf;
            const page = render(
                getModernWebviewContent({ version, versionLabel: label }, "zh"),
                {},
                {
                    clock,
                    beforeParse(window) {
                        raf = attachFrameSpy(window);
                    }
                }
            );
            try {
                const doc = page.document;
                doc.documentElement.scrollTop = 120;
                const beforeMessages = page.messages.length;

                clickVersion(page);
                await clock.advance(100);
                clickVersion(page);
                await clock.advance(100);
                clickVersion(page);

                assert.strictEqual(doc.body.classList.contains("easter-egg-active"), true);
                const stage = doc.getElementById("easterEggStage");
                assert.ok(stage, "celebration stage is mounted");
                assert.strictEqual(stage.dataset.eggId, "downloads-10k");
                assert.strictEqual(stage.getAttribute("role"), "dialog");
                assert.strictEqual(doc.documentElement.scrollTop, 0);
                assert.ok(doc.getElementById("easterEggCanvas"), "confetti canvas is mounted");
                assert.strictEqual(stage.querySelector(".easter-egg-card"), null, "card wrapper is removed");
                assert.strictEqual(stage.querySelector(".easter-egg-mark"), null, "EP mark is removed");
                assert.strictEqual(stage.querySelector(".easter-egg-actions"), null, "bottom action bar is removed");
                assert.strictEqual(doc.getElementById("easterEggReplay"), null, "replay button is removed");

                const closeBtn = doc.getElementById("easterEggClose");
                assert.ok(closeBtn, "close button is mounted");
                assert.strictEqual(closeBtn.parentElement, stage, "close button sits directly on the stage");
                assert.strictEqual(closeBtn.classList.contains("easter-egg-close"), true);
                assert.strictEqual(closeBtn.textContent, "×");
                assert.strictEqual(closeBtn.title, "关闭");
                assert.strictEqual(closeBtn.getAttribute("aria-label"), "关闭");

                assert.strictEqual(stage.querySelector(".easter-egg-badge"), null, "badge is removed");
                assert.strictEqual(stage.querySelector(".easter-egg-metric"), null, "metric is removed");
                assert.strictEqual(stage.querySelector(".easter-egg-body"), null, "body copy is removed");
                assert.strictEqual(
                    stage.querySelector(".easter-egg-title").textContent,
                    "EmberProbe累计下载量突破10000+"
                );
                assert.strictEqual(stage.querySelector(".easter-egg-subtitle").textContent, "Ember与你同在");
                assert.strictEqual(stage.querySelector(".easter-egg-credits-title").textContent, "特别感谢");
                assert.strictEqual(
                    stage.querySelector('[data-credit-group="community"] .easter-egg-credit-label').textContent,
                    "QQ Issue"
                );

                const githubNames = [
                    ...stage.querySelectorAll('[data-credit-group="github"] .easter-egg-credit-name')
                ].map((el) => el.textContent);
                assert.strictEqual(githubNames.length, 14);
                for (const name of ["PraySky1337", "Octo-Z", "111222121"]) {
                    assert.ok(githubNames.includes(name), `GitHub credit ${name} is rendered`);
                }

                const communityNames = [
                    ...stage.querySelectorAll('[data-credit-group="community"] .easter-egg-credit-name')
                ].map((el) => el.textContent);
                assert.strictEqual(communityNames.length, 31);
                for (const name of ["狗头军师", "是杰杰鸭🇨🇳", "\u115f\u1160", "砕蒼", "......", "B！", "ΖÈБЯÂ"]) {
                    assert.ok(communityNames.includes(name), `community credit ${name} is rendered`);
                }
                assert.strictEqual(stage.querySelector(".easter-egg-footnote").textContent, "以及屏幕前的你");

                assert.strictEqual(
                    page.messages.length,
                    beforeMessages,
                    "triggering the easter egg posts no unexpected host messages"
                );

                // Both the initial animation frame and the delayed second ribbon wave run cleanly.
                assert.ok(raf.callbacks.length >= 1, "animation loop starts");
                assert.ok(raf.step(clock.now()) >= 1);
                await clock.advance(320);
                assert.ok(raf.step(clock.now() + 16) >= 1, "second side wave continues animating");

                // Close button restores the sidebar and scroll position.
                closeBtn.click();
                assert.strictEqual(doc.body.classList.contains("easter-egg-active"), false);
                assert.strictEqual(doc.getElementById("easterEggStage"), null);
                assert.strictEqual(doc.documentElement.scrollTop, 120);
                assert.ok(raf.cancelled.length >= 1, "closing cancels active animation frames");

                // Escape also dismisses after reopening.
                clickVersion(page);
                clickVersion(page);
                clickVersion(page);
                assert.ok(doc.getElementById("easterEggStage"));
                doc.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
                assert.strictEqual(doc.getElementById("easterEggStage"), null);
                assert.strictEqual(doc.body.classList.contains("easter-egg-active"), false);
                page.assertHealthy();
            } finally {
                page.close();
            }
        }
    });

    await scenario("Click timing window and non-primary clicks guard the triple-click trigger", async () => {
        const clock = new FakeClock();
        const page = render(getModernWebviewContent({ version: "0.9.5", versionLabel: "v0.9.5" }, "en"), {}, { clock });
        try {
            const doc = page.document;
            clickVersion(page, { button: 2 });
            clickVersion(page, { button: 2 });
            clickVersion(page, { button: 2 });
            assert.strictEqual(doc.getElementById("easterEggStage"), null, "secondary mouse clicks are ignored");

            clickVersion(page);
            await clock.advance(100);
            clickVersion(page);
            await clock.advance(TRIPLE_CLICK_WINDOW_MS + 50);
            clickVersion(page);
            assert.strictEqual(doc.getElementById("easterEggStage"), null, "clicks outside the timing window reset");

            await clock.advance(100);
            clickVersion(page);
            await clock.advance(100);
            clickVersion(page);
            assert.ok(doc.getElementById("easterEggStage"), "two more fast clicks complete the new triple-click");
            page.assertHealthy();
        } finally {
            page.close();
        }
    });

    await scenario("Language switching, reduced motion, and resize update the active easter egg stage", async () => {
        const clock = new FakeClock();
        let raf;
        const page = render(
            getModernWebviewContent({ version: "0.9.5", versionLabel: "v0.9.5" }, "zh"),
            {},
            {
                clock,
                beforeParse(window) {
                    raf = attachFrameSpy(window);
                    window.matchMedia = (query) => ({
                        matches: query === "(prefers-reduced-motion: reduce)",
                        media: query,
                        addEventListener() {},
                        removeEventListener() {}
                    });
                }
            }
        );
        try {
            const doc = page.document;
            clickVersion(page);
            clickVersion(page);
            clickVersion(page);

            const stage = doc.getElementById("easterEggStage");
            assert.ok(stage);
            assert.strictEqual(raf.callbacks.length, 0, "reduced motion draws a static frame without rAF loop");

            page.send({ type: "setLang", lang: "en" });
            assert.strictEqual(stage.getAttribute("aria-label"), "EmberProbe celebration easter egg");
            assert.strictEqual(
                stage.querySelector(".easter-egg-title").textContent,
                "EmberProbe Reaches 10,000+ Downloads"
            );
            assert.strictEqual(stage.querySelector(".easter-egg-subtitle").textContent, "Ember Is Always With You");
            assert.strictEqual(stage.querySelector(".easter-egg-credits-title").textContent, "Special Thanks");
            assert.strictEqual(
                stage.querySelector('[data-credit-group="github"] .easter-egg-credit-label').textContent,
                "GitHub Issues & PRs"
            );
            assert.strictEqual(
                stage.querySelector('[data-credit-group="community"] .easter-egg-credit-label').textContent,
                "QQ Issues"
            );
            assert.strictEqual(
                stage.querySelector(".easter-egg-footnote").textContent,
                "And you, right in front of the screen"
            );
            const closeBtn = doc.getElementById("easterEggClose");
            assert.strictEqual(closeBtn.textContent, "×");
            assert.strictEqual(closeBtn.title, "Close");
            assert.strictEqual(closeBtn.getAttribute("aria-label"), "Close");

            page.window.dispatchEvent(new page.window.Event("resize"));
            assert.ok(doc.getElementById("easterEggCanvas").width >= 200);
            page.assertHealthy();
        } finally {
            page.close();
        }
    });

    await scenario("Versions without an easter egg keep the triple-click entry point inert", async () => {
        for (const [version, versionLabel] of [
            ["0.9.4", "v0.9.4"],
            ["0.9.6", "v0.9.6"],
            ["", ""]
        ]) {
            const clock = new FakeClock();
            const page = render(getModernWebviewContent({ version, versionLabel }, "zh"), {}, { clock });
            try {
                clickVersion(page);
                await clock.advance(80);
                clickVersion(page);
                await clock.advance(80);
                clickVersion(page);

                assert.strictEqual(page.document.body.classList.contains("easter-egg-active"), false);
                assert.strictEqual(page.document.getElementById("easterEggStage"), null);
                page.assertHealthy();
            } finally {
                page.close();
            }
        }
    });

    await scenario("MainViewProvider forwards the extension version to the sidebar webview", async () => {
        const env = createProvider();
        try {
            env.context.extension.packageJSON.version = "0.9.5";
            const page = render(env.provider.getModernWebviewContent());
            try {
                assert.strictEqual(page.window.__APP_VERSION__, "0.9.5");
                clickVersion(page);
                clickVersion(page);
                clickVersion(page);
                assert.ok(page.document.getElementById("easterEggStage"));
                page.assertHealthy();
            } finally {
                page.close();
            }

            env.context.extension.packageJSON.version = "0.9.4";
            const inert = render(env.provider.getModernWebviewContent());
            try {
                assert.strictEqual(inert.window.__APP_VERSION__, "0.9.4");
                clickVersion(inert);
                clickVersion(inert);
                clickVersion(inert);
                assert.strictEqual(inert.document.getElementById("easterEggStage"), null);
                inert.assertHealthy();
            } finally {
                inert.close();
            }
        } finally {
            await env.dispose();
        }
    });
    console.log("Sidebar easter egg tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
