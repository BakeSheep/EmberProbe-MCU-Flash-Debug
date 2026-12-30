"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { render } = require("./helpers/render-webview");
const { FakeClock } = require("./helpers/fake-clock");

const { getModernWebviewContent } = require("../src/modernView");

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

    console.log("Sidebar easter egg tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
