"use strict";

// Real entry points and adverse paths that the happy-path walkthrough cannot cover.
// Use the built project subdirectory, never the production site or a real vscode: handler.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { withSite, dependency } = require("./browser");
const { content, links, extensionId } = require("../content");
const { origin } = require("../template");

async function open(browser, width, height, options = {}) {
    const page = await browser.newPage({ viewport: { width, height }, ...options });
    page.setDefaultTimeout(18000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(() => {
        window.protocols = [];
        document.addEventListener(
            "click",
            (event) => {
                const link = event.target.closest('a[href^="vscode:"]');
                if (!link) return;
                event.preventDefault();
                window.protocols.push(link.href);
            },
            true
        );
    });
    return {
        page,
        async finish() {
            await page.close();
            assert.deepEqual(errors, []);
        }
    };
}

async function accessible(page, name) {
    await page.addScriptTag({ path: require.resolve(dependency("axe-core") + "/axe.min.js") });
    const failures = await page.evaluate(async () => {
        const result = await window.axe.run(document, {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
            iframes: false
        });
        return result.violations.map(({ id, nodes }) => [
            id,
            nodes.slice(0, 4).map((node) => [node.target, node.failureSummary])
        ]);
    });
    if (failures.length) console.error(name, JSON.stringify(failures));
    return failures.length;
}

async function install(page, url, lang, mobile) {
    const c = content[lang];
    await page.locator(".hero-actions .primary").click();
    await page.waitForURL(url + "install/");
    const readme = fs.readFileSync(lang === "en" ? "README_EN.md" : "README.md", "utf8");
    const route = readme.match(/\((https:[^()]+\/install\/)\)/)[1];
    assert.equal(route.replace(origin, ""), lang === "en" ? "en/install/" : "install/");
    for (const direct of [false, true]) {
        if (direct) await page.goto(url + "install/");
        assert.deepEqual(await page.evaluate(() => window.protocols), mobile ? [] : [links.install]);
        assert.equal(await page.locator("h1").textContent(), mobile ? c.installHeading : c.installAttempt);
        assert.equal(
            await page.locator(".install-actions .primary").getAttribute("href"),
            mobile ? links.marketplace : links.install
        );
        assert.equal(await page.locator(".install-command code").textContent(), "ext install " + extensionId);
        for (const target of [links.vsx, links.marketplace])
            assert(await page.locator(`a[href="${target}"]`).isVisible());
    }
}

async function assertHeroLayout(page) {
    const copy = await page.locator(".hero-copy").boundingBox();
    const image = await page.locator(".hero-card").boundingBox();
    assert(image.x + image.width <= copy.x || copy.y + copy.height <= image.y, "Hero image obscures the copy");
}

async function initial(page, url, lang) {
    const movies = [];
    page.on("request", (req) => {
        if (req.url().endsWith(".mp4")) movies.push(req.url());
    });
    await page.goto(url);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => document.querySelector(".hero-card img").naturalWidth > 0);
    assert.deepEqual(movies, []);
    await assertHeroLayout(page);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.match(
        await page.locator(".hero-card img").evaluate((img) => img.currentSrc),
        new RegExp("hero-" + lang + "(-narrow)?\\.webp$")
    );
    assert.equal(
        await page.evaluate(
            () => performance.getEntriesByType("resource").filter((r) => r.name.includes("/hero-")).length
        ),
        1
    );
}

async function mobile(browser, url, lang) {
    const { page, finish } = await open(browser, 390, 844, { isMobile: true, hasTouch: true, reducedMotion: "reduce" });
    await initial(page, url, lang);
    assert(await page.locator(".clips-link").isVisible());
    let issues = await accessible(page, lang + " mobile");
    await page.locator(".contents summary").focus();
    await page.keyboard.press("Enter");
    await page.locator('.contents a[href="#rtt"]').click();
    await page.waitForFunction(
        () =>
            location.hash === "#rtt" &&
            document.querySelector("#rtt").getBoundingClientRect().top >= 56 &&
            document.querySelector("#rtt").getBoundingClientRect().top < innerHeight
    );
    assert(!(await page.locator(".contents").evaluate((el) => el.open)));
    await page.locator("[data-language]").click();
    await page.waitForURL("**/#rtt");
    assert.notEqual(await page.locator("html").getAttribute("lang"), content[lang].htmlLang);
    await page.goto(url);
    await install(page, url, lang, true);
    issues += await accessible(page, lang + " mobile install");
    for (const width of [320, 390, 900]) {
        await page.setViewportSize({ width, height: 700 });
        await page.goto(url + "demo/");
        assert.equal(await page.locator("#demo-editor").getAttribute("src"), null);
        assert.equal(page.frames().filter((frame) => frame.url().includes("/editor/")).length, 0);
        assert(await page.locator("#simulation-label").isVisible());
        assert(await page.locator("#mobile-link").isVisible());
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await page.locator("#load-editor").click();
    await page.frameLocator("#demo-editor").locator("#menubar").waitFor({ state: "attached" });
    assert(await page.locator(".editor-scroll").evaluate((el) => document.activeElement === el));
    await finish();
    return issues;
}

async function desktop(browser, url, lang) {
    const { page, finish } = await open(browser, 1440, 900);
    await initial(page, url, lang);
    let issues = await accessible(page, lang + " desktop");
    await install(page, url, lang, false);
    issues += await accessible(page, lang + " install");
    await page.goto(url);
    const track = page.locator(".deck-on");
    await track.waitFor();
    const dot = page.locator("[data-dot]").last();
    await dot.focus({ preventScroll: true });
    await page.keyboard.press("Enter");
    const selected = page.locator("#rtt [data-toggle]");
    await page.waitForFunction(() => document.activeElement === document.querySelector("#rtt [data-toggle]"));
    assert.equal(await dot.getAttribute("aria-current"), "true");
    assert.equal(await page.locator("[data-card][inert]").count(), 4);
    assert.match(await selected.getAttribute("aria-label"), /RTT/);
    await page.keyboard.press("Tab");
    assert(await page.locator("#rtt [data-enlarge]").evaluate((el) => document.activeElement === el));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForSelector(".motion, .deck-on, [inert]", { state: "detached" });
    await page.waitForFunction(() => Array.from(document.querySelectorAll("video")).every((video) => video.paused));
    assert(await selected.isVisible());
    await assertHeroLayout(page);
    await page.waitForFunction(() => document.querySelector("#rtt").getBoundingClientRect().top < window.innerHeight);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await track.waitFor();
    for (const height of [290, 320, 400]) {
        await page.setViewportSize({ width: 1024, height });
        await track.waitFor({ state: "detached" });
        assert(
            await page
                .locator(".tool")
                .evaluateAll((items) =>
                    items.every((item) => item.clientWidth > 300 && item.clientHeight > 200 && !item.inert)
                )
        );
    }
    await finish();
    return issues;
}

async function fallback(browser, url, lang) {
    const nojs = await open(browser, 390, 844, { javaScriptEnabled: false });
    const { page } = nojs;
    await page.goto(url);
    assert.equal(await page.locator(".controls:visible").count(), 0);
    assert.equal(await page.locator(".clip-description:visible").count(), 14);
    await page.locator(".hero-actions .primary").click();
    assert.equal(await page.locator("h1").textContent(), content[lang].installHeading);
    await page.goto(url + "demo/");
    assert.equal(await page.title(), content[lang].demoTitle);
    assert(await page.getByText(content[lang].noScript, { exact: false }).first().isVisible());
    await nojs.finish();

    const check = await open(browser, 1280, 800, { reducedMotion: "reduce" });
    const tab = check.page;
    await tab.route("**/site.js", (route) => route.abort());
    await tab.goto(url);
    assert.equal(await tab.locator(".controls:visible").count(), 0);
    assert.equal(await tab.locator(".clip-description:visible").count(), 14);
    await tab.unroute("**/site.js");
    await tab.route("**/*.mp4", (route) => route.fulfill({ status: 404 }));
    await tab.goto(url);
    const first = tab.locator("#config [data-toggle]");
    await first.click();
    await tab.locator("#config .clip-failed").waitFor();
    assert.equal(await first.textContent(), content[lang].retry);
    assert(await tab.locator("#config .clip-description strong").isVisible());
    await tab.unroute("**/*.mp4");
    if (await tab.evaluate(() => document.createElement("video").canPlayType('video/mp4; codecs="avc1.42E01E"'))) {
        await first.click();
        await tab.waitForFunction(() => document.querySelector("#config video").currentTime > 0);
        await tab.locator("#flash [data-toggle]").click();
        await tab.waitForFunction(() => document.querySelector("#flash video").currentTime > 0);
        assert(await tab.locator("#config video").evaluate((video) => video.paused));
        await tab.locator("#flash [data-toggle]").press("Enter");
        assert(await tab.locator("#flash video").evaluate((video) => video.paused));
        console.log(lang, "H.264 retry, playback and pause passed");
    } else console.log("H.264 decoding unavailable in this browser");
    await check.finish();
}

async function skipPrerequisites(browser, base) {
    const { page, finish } = await open(browser, 1024, 400);
    await page.goto(base + "en/");
    await page.locator(".tour-link").click();
    const chapter = page.locator(".tour-chapter > button");
    const shell = page.frameLocator("#demo-editor");
    const sidebar = shell.frameLocator("#sidebarFrame");
    const skip = page.getByRole("button", { name: content.en.tourSkip });
    const current = page.locator(".tour-step.current strong");
    await chapter.nth(2).click();
    await skip.click();
    await sidebar.locator('[data-command="mcu-vscode.debug"]').click();
    await shell.locator("#dbgStop:enabled").waitFor();
    assert.equal(await current.innerText(), "Stop");
    assert.equal(await page.locator(".tour-step.skipped").count(), 3);
    await shell.locator("#dbgStop").click();
    await current.filter({ hasText: "Debug Without Reset" }).waitFor();
    await sidebar.locator('[data-command="mcu-vscode.attachDebug"]').click();
    await page.locator(".tour-chapter.current.done").waitFor();
    assert.equal(await page.locator(".tour-chapter.current .number").innerText(), "–");
    await page.locator(".tour-actions .primary").click();
    await page.locator("#tour-spot:not([hidden])").waitFor();
    await sidebar.locator("#varSearch").fill("target");
    await page.locator(".tour-step.done").waitFor();
    for (const kind of ["watch", "write"]) {
        await sidebar.locator(`.av-${kind}[data-selection-name="g_target_rpm"]`).click();
        await page
            .locator(".tour-step.done")
            .nth(kind === "watch" ? 1 : 2)
            .waitFor();
    }
    await skip.click();
    await page.locator(".tour-chapter.current.done").waitFor();
    assert.equal(await page.locator(".tour-step.skipped").count(), 2);
    assert.equal(await page.locator(".tour-chapter.current .number").innerText(), "–");
    assert(await sidebar.locator('.write-row[data-reorder-key="g_target_rpm"] .write-input').isDisabled());
    await page.locator(".tour-actions .primary").click();
    await page.locator("#tour-spot:not([hidden])").waitFor();
    assert.equal(await chapter.nth(4).getAttribute("aria-current"), "step");
    await finish();
}

async function tour(browser, base) {
    const { page, finish } = await open(browser, 1440, 900);
    await page.addInitScript(() => {
        if (window !== top) return;
        const raf = window.requestAnimationFrame.bind(window);
        const cancel = window.cancelAnimationFrame.bind(window);
        const pending = new Set();
        window.pendingSpots = () => pending.size;
        window.requestAnimationFrame = (callback) => {
            if (callback.name !== "placeSpot") return raf(callback);
            const id = raf((t) => {
                pending.delete(id);
                callback(t);
            });
            pending.add(id);
            return id;
        };
        window.cancelAnimationFrame = (id) => {
            pending.delete(id);
            cancel(id);
        };
    });
    const ready = () => page.waitForSelector("#tour-spot:not([hidden])");
    const chapter = page.locator(".tour-chapter > button");
    const action = page.locator(".tour-actions button").first();
    await page.goto(base + "demo/?lang=en&chapter=agent");
    await ready();
    assert.equal(await page.locator("html").getAttribute("lang"), "en");
    assert.equal(await page.frameLocator("#demo-editor").locator("#menubar button").first().textContent(), "File");
    for (let i = 1; i <= 2; i++) {
        await action.click();
        await page.waitForFunction((n) => document.querySelectorAll(".tour-step.skipped").length === n, i);
    }
    await action.click();
    await page.locator(".tour-chapter.current.done").waitFor();
    await action.click();
    await ready();
    assert.equal(await chapter.first().getAttribute("aria-current"), "step");
    await chapter.nth(4).click();
    await ready();
    await action.click();
    // Skipping the picker must also skip the slider that depends on it.
    await page.waitForFunction(() => document.querySelectorAll(".tour-step.skipped").length === 2);
    await ready();
    await page.locator("#demo-language").click();
    await page.waitForURL("**/demo/?chapter=waveform");
    await ready();
    assert.equal(await chapter.nth(4).getAttribute("aria-current"), "step");
    const issues = await accessible(page, "desktop tour");
    for (let i = 0; i < 20; i++) {
        await chapter.nth(i % 2 ? 0 : 10).click();
        await ready();
        assert.equal(await page.evaluate(() => window.pendingSpots()), 1);
    }
    await page.locator("#tour-exit").click();
    assert.equal(await page.evaluate(() => window.pendingSpots()), 0);
    assert(await page.locator("#tour-resume").evaluate((el) => el === document.activeElement));
    await page.route("**/editor/?*", (route) => route.abort());
    await page.locator("#tour-resume").click();
    await page.locator(".tour-actions p").waitFor();
    assert.equal(await action.textContent(), content.zh.retry);
    await page.unroute("**/editor/?*");
    await action.click();
    await ready();
    await finish();
    return issues;
}

withSite(async (browser, base) => {
    let issues = 0;
    for (const lang of ["zh", "en"]) {
        const url = base + (lang === "en" ? "en/" : "");
        for (const check of [mobile, desktop, fallback]) {
            console.log(lang, check.name);
            issues += (await check(browser, url, lang)) || 0;
        }
    }
    console.log("Tour interruption and recovery");
    await skipPrerequisites(browser, base);
    issues += await tour(browser, base);
    assert.equal(issues, 0, "Accessibility checks failed");
    console.log("Browser paths passed");
});
