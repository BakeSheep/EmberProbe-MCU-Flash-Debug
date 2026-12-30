"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { JSDOM } = require("jsdom");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { render } = require("./helpers/render-webview");
const { formatSiteVersion } = require("../website/build");
const { home, installPage, origin } = require("../website/template");
const { createSiteServer, base } = require("../website/serve");
const { content, extensionId, chipVendors, agentClients, mcpTools } = require("../website/content");
const { TOOLS } = require("../src/mcp/tools");
const { cjkText, covered } = require("../website/capture/fonts");
const timeline = require("../website/assets/media/timeline.json");
const { publisher, name, version } = require("../package.json");

// Claims the product no longer makes.
const RETIRED = [/跳过擦写|一致时跳过|skips? (the )?(erase|write)|仅暂停时|only while paused\. Peripheral/i];

function testPages() {
    for (const lang of ["zh", "en"]) {
        const dom = new JSDOM(home(lang, "1.2.3-test"));
        const doc = dom.window.document;
        assert.equal(doc.documentElement.lang, content[lang].htmlLang);
        assert.equal(doc.querySelectorAll("h1").length, 1);
        assert.equal(doc.querySelectorAll(".points li").length, pointCount(content[lang]));
        assert.equal(doc.querySelectorAll(".pills li:not([aria-hidden])").length, supportCount(content[lang]));
        assert.ok(doc.querySelector(".hero-card img").getAttribute("alt"), "the first image is described");
        const [install, marketplace] = doc.querySelectorAll(".hero-actions a:not([hidden])");
        const extensionId = `${publisher}.${name}`;
        assert.equal(install.getAttribute("href"), `vscode:extension/${extensionId}`);
        assert.equal(marketplace.href, `https://marketplace.visualstudio.com/items?itemName=${extensionId}`);
        assert.ok(doc.querySelector(".footer").textContent.includes("1.2.3-test"));
        assert.equal(doc.querySelectorAll("iframe").length, 0, "homepage does not load the editor");
        const videos = [...doc.querySelectorAll("video")];
        assert.equal(videos.length, clipIds(content[lang]).length + content[lang].tools.items.length);
        for (const video of videos) {
            assert.equal(video.getAttribute("preload"), "none");
            assert.ok(video.hasAttribute("data-src"));
            const poster = video.parentElement.querySelector(".clip-poster");
            assert.ok(poster.hasAttribute("data-poster"));
            assert.equal(poster.hasAttribute("src"), false);
            assert.equal(video.querySelector("source"), null);
            assert.equal(video.hasAttribute("src") || video.hasAttribute("poster"), false);
            assert.ok(video.hasAttribute("aria-label"));
        }
        for (const pattern of RETIRED) assert.doesNotMatch(doc.body.textContent, pattern);
        const pageUrl = new URL(lang === "en" ? "en/" : "", origin);
        for (const image of doc.querySelectorAll("img[src]")) {
            assert.ok(new URL(image.src, pageUrl).pathname.startsWith(new URL(origin).pathname));
            assert.ok(image.hasAttribute("alt"));
        }
        assert.equal(doc.querySelector('link[rel="canonical"]').href, pageUrl.href);
        assert.equal(doc.querySelectorAll('link[rel="alternate"]').length, 3);
        dom.window.close();
    }
}

const zoneClips = (zone) => [...zone.states.items.map((state) => state.id), zone.chart.id];
const clipIds = (c) =>
    c.chapters.flatMap((chapter) => (chapter.zone ? zoneClips(chapter.zone) : chapter.clip || chapter.id));
const zoneStills = (zone) => [
    ...zone.modes.cards.map((card) => ({ id: card.shot })),
    ...zone.types.gallery,
    ...zone.chart.shots
];
const pointCount = (c) => c.chapters.reduce((total, chapter) => total + (chapter.points?.length ?? 0), 0);
const supportCount = (c) =>
    c.chapters.reduce(
        (total, chapter) =>
            total +
            (chapter.support
                ? chapter.support.probes.items.length +
                  chipVendors.reduce((count, [, , series]) => count + series.length, 0) +
                  chapter.support.systems.items.length
                : 0),
        0
    );

function testChaptersMatchRecordings() {
    for (const c of Object.values(content)) {
        for (const id of clipIds(c)) assert.ok(timeline[id]?.steps, id);
        for (const chapter of c.chapters.filter((item) => item.zone)) {
            for (const still of zoneStills(chapter.zone)) assert.ok(timeline[still.id]?.still, still.id);
        }
        for (const chapter of c.chapters.filter((item) => item.shot)) assert.ok(timeline[chapter.shot.id]?.still);
        for (const tool of c.tools.items) assert.ok(timeline[tool.id], tool.id);
    }
    for (const [name, media] of Object.entries(timeline)) {
        if (media.still) {
            for (const lang of ["zh", "en"]) {
                const { width, height } = media[lang] || media;
                assert.ok(width > 0 && height > 0, `${name} ${lang}`);
            }
        } else {
            assert.ok(media.duration > 0 && media.steps.length > 0, name);
        }
    }
}

function testAgentCapabilities() {
    const toolNames = TOOLS.map((tool) => tool.name).sort();
    assert.deepStrictEqual(Object.values(mcpTools).flat().sort(), toolNames, "cover every tool exactly once");
    for (const lang of ["zh", "en"]) {
        const dom = new JSDOM(home(lang, "1.2.3-test"));
        try {
            const doc = dom.window.document;
            const agent = doc.getElementById("agent");
            assert.equal(agent.querySelector(".talk"), null);
            const clients = [...agent.querySelectorAll(".client-logos li")];
            assert.ok(agent.querySelector('img[src$="workbuddy.svg"]'));
            assert.deepStrictEqual(
                clients.map((client) => client.textContent),
                agentClients.map(([, name]) => name)
            );
            for (const client of clients) {
                const image = client.querySelector("img");
                const asset = path.join(__dirname, "../website", lang === "en" ? "en" : "", image.getAttribute("src"));
                assert.ok(fs.existsSync(asset), asset);
                assert.equal(image.getAttribute("alt"), "", "the adjacent client name labels the logo");
            }
            assert.deepStrictEqual(
                [...agent.querySelectorAll(".capability-tools code")].map((code) => code.textContent).sort(),
                toolNames,
                "both languages render the complete MCP catalogue"
            );
            assert.equal(agent.querySelectorAll(".capability-card").length, 6);
            assert.equal(agent.querySelectorAll(".capability-tool-group").length, Object.keys(mcpTools).length);
            for (const details of agent.querySelectorAll("details.capability-tools")) {
                assert.ok(details.querySelector("summary").textContent);
                assert.equal(details.open, false, "tool details start collapsed");
            }
        } finally {
            dom.window.close();
        }
    }
}

async function testClipPlayback() {
    const clock = new FakeClock();
    const observers = [];
    const reduced = { matches: false, addEventListener: () => {} };
    let hidden = false;
    const view = render(
        home("en", "1.2.3-test"),
        {},
        {
            beforeParse(window) {
                window.matchMedia = (query) =>
                    query.includes("reduced") ? reduced : { matches: true, addEventListener: () => {} };
                window.IntersectionObserver = class {
                    constructor(notify) {
                        observers.push(notify);
                    }
                    observe() {}
                    unobserve() {}
                };
                window.setTimeout = clock.schedule;
                window.clearTimeout = clock.cancel;
                window.performance.now = clock.now;
                Object.defineProperty(window.document, "hidden", { get: () => hidden });
                const playing = new Set();
                const media = window.HTMLMediaElement.prototype;
                Object.defineProperty(media, "paused", {
                    get: function () {
                        return !playing.has(this);
                    }
                });
                media.play = function () {
                    assert.equal(playing.size, 0, "only one recording should play");
                    playing.add(this);
                    return Promise.resolve();
                };
                media.pause = function () {
                    playing.delete(this);
                };
            }
        }
    );
    try {
        const [first, second, third] = [...view.document.querySelectorAll(".clip-frame")];
        const [firstVideo, secondVideo, thirdVideo] = [first, second, third].map((clip) => clip.querySelector("video"));
        let presentFirstFrame;
        thirdVideo.requestVideoFrameCallback = (callback) => {
            presentFirstFrame = callback;
            return 1;
        };
        view.window.eval(fs.readFileSync(path.join(__dirname, "../website/site.js"), "utf8"));
        const [near, visible] = observers;
        const entry = (target, ratio) => ({ target, intersectionRatio: ratio, isIntersecting: ratio > 0 });
        near([entry(first, 1)]);
        assert.match(first.querySelector(".clip-poster").src, /-narrow\.webp$/);
        assert.equal(second.querySelector(".clip-poster").hasAttribute("src"), false, "narrow posters are also lazy");
        visible([entry(first, 0.8)]);
        visible([entry(first, 0), entry(second, 0.6), entry(third, 0.9)]);
        assert.ok([firstVideo, secondVideo, thirdVideo].every((video) => !video.hasAttribute("src")));
        await clock.advance(150);
        view.window.dispatchEvent(new view.window.Event("scroll"));
        await clock.advance(199);
        assert.equal(thirdVideo.hasAttribute("src"), false, "scrolling delays the pending video download");
        await clock.advance(1);
        assert.equal(thirdVideo.getAttribute("src"), thirdVideo.dataset.srcNarrow);
        assert.equal(thirdVideo.paused, false);
        assert.equal(firstVideo.hasAttribute("src") || secondVideo.hasAttribute("src"), false);
        thirdVideo.dispatchEvent(new view.window.Event("playing"));
        assert.equal(third.querySelector(".frame-ready"), null, "keep the poster until a frame is presented");
        presentFirstFrame();
        assert.ok(third.querySelector(".frame-ready"));

        const secondToggle = second.querySelector("[data-toggle]");
        secondToggle.click();
        assert.equal(secondVideo.paused, false, "manual playback starts immediately");
        assert.equal(thirdVideo.paused, true);
        secondVideo.dispatchEvent(new view.window.Event("playing"));
        assert.ok(second.querySelector(".frame-ready"), "playing reveals the video without frame callback support");
        visible([entry(first, 1)]);
        secondToggle.click();
        assert.equal(secondVideo.paused, true);
        assert.ok(second.querySelector(".frame-ready"), "pausing keeps the current frame on screen");
        assert.equal(firstVideo.hasAttribute("src"), false, "pausing does not immediately load another recording");
        secondToggle.click();
        hidden = true;
        view.document.dispatchEvent(new view.window.Event("visibilitychange"));
        assert.equal(secondVideo.paused, true);
        hidden = false;
        reduced.matches = true;
        visible([entry(second, 0), entry(first, 1)]);
        await clock.advance(200);
        assert.equal(firstVideo.hasAttribute("src"), false, "reduced motion disables autoplay");
        first.querySelector("[data-toggle]").click();
        assert.equal(firstVideo.paused, false);
        view.assertHealthy();
    } finally {
        view.close();
    }
}

function testFontsCoverPages() {
    const subset = new Set(fs.readFileSync(covered, "utf8"));
    const missing = [...cjkText()].filter((character) => !subset.has(character));
    assert.deepStrictEqual(missing, [], "run website/capture/fonts.js to rebuild the font subset");
}

function testInstallRedirect() {
    const installScript = fs.readFileSync(path.join(__dirname, "../website/install.js"), "utf8");
    const baseOrigin = new URL(origin);
    for (const lang of ["zh", "en"]) {
        const pagePath = lang === "en" ? "en/install/" : "install/";
        const pageUrl = new URL(pagePath, origin);
        const dom = new JSDOM(installPage(lang), { url: pageUrl.href });
        try {
            const doc = dom.window.document;
            assert.equal(doc.documentElement.lang, content[lang].htmlLang);
            assert.equal(doc.querySelector('meta[name="robots"]').getAttribute("content"), "noindex");
            assert.equal(doc.querySelector('link[rel="canonical"]').href, pageUrl.href);
            const noscript = doc.querySelector("noscript");
            assert.ok(noscript);
            assert.ok(noscript.innerHTML.includes('http-equiv="refresh"'));
            assert.ok(noscript.innerHTML.includes(`vscode:extension/${extensionId}`));

            const open = doc.getElementById("install-open");
            assert.equal(open.getAttribute("href"), `vscode:extension/${extensionId}`);
            const [, marketplace] = doc.querySelectorAll(".install-actions a");
            assert.equal(marketplace.href, `https://marketplace.visualstudio.com/items?itemName=${extensionId}`);
            assert.ok(doc.querySelector(".install-command code").textContent.includes(`ext install ${extensionId}`));

            for (const element of doc.querySelectorAll("link[href], script[src], img[src], a[href]")) {
                const raw = element.getAttribute("href") || element.getAttribute("src");
                if (raw.startsWith("vscode:") || raw.startsWith("https://marketplace.visualstudio.com/")) continue;
                const resolved = new URL(raw, pageUrl);
                assert.equal(resolved.origin, baseOrigin.origin);
                assert.ok(resolved.pathname.startsWith(baseOrigin.pathname), `${pagePath}: escapes base ${raw}`);
            }
        } finally {
            dom.window.close();
        }
    }

    const markup = installPage("zh").replace(/<script [^>]+><\/script>/g, "");
    for (const mode of ["desktop", "mobile-ua", "coarse-touch"]) {
        let clicks = 0;
        const view = render(
            markup,
            {},
            {
                url: origin + "install/",
                beforeParse(window) {
                    if (mode === "mobile-ua") {
                        Object.defineProperty(window.navigator, "userAgent", {
                            value: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
                            configurable: true
                        });
                    }
                    window.matchMedia = (query) => ({
                        matches: mode === "coarse-touch" && query.includes("pointer: coarse")
                    });
                }
            }
        );
        try {
            view.document.getElementById("install-open").addEventListener("click", (event) => {
                event.preventDefault();
                clicks++;
            });
            view.window.eval(installScript);
            assert.equal(clicks, mode === "desktop" ? 1 : 0, mode);
            view.assertHealthy();
        } finally {
            view.close();
        }
    }
}

async function testServer() {
    const directory = fs.mkdtempSync(path.join(require("os").tmpdir(), "emberprobe-site-"));
    const site = path.join(directory, "site");
    fs.mkdirSync(site);
    fs.writeFileSync(path.join(directory, "private.txt"), "outside");
    fs.writeFileSync(path.join(site, "index.html"), "home");
    fs.writeFileSync(path.join(site, "clip.mp4"), "0123456789");
    const server = createSiteServer(site);
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    function request(url, headers) {
        return new Promise((resolve, reject) => {
            http.get({ host: "127.0.0.1", port: server.address().port, path: url, headers }, (response) => {
                response.resume();
                response.on("end", () => resolve({ status: response.statusCode, location: response.headers.location }));
            }).on("error", reject);
        });
    }
    try {
        assert.deepStrictEqual(await request("/"), { status: 302, location: base });
        assert.equal((await request(base + "?lang=en")).status, 200);
        assert.equal((await request(base + "clip.mp4")).status, 200);
        assert.equal((await request("/clip.mp4")).status, 404);
        assert.equal((await request(base + "%2e%2e/private.txt")).status, 404);
        assert.equal((await request(base + "%")).status, 400);
        assert.equal((await request(base + "clip.mp4", { Range: "bytes=2-5" })).status, 206);
        assert.equal((await request(base + "clip.mp4", { Range: "bytes=10-" })).status, 416);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

(async () => {
    scenario("both languages render complete static pages under the project base", testPages);
    scenario("the website labels the next development version as beta", () => {
        const changelog = ["## [Unreleased]", "## [1.3.0-rc.1] - 2026-11-29", "## [1.2.1] - 2026-11-22"];
        for (const newline of ["\n", "\r\n"]) {
            const text = changelog.join(newline);
            assert.strictEqual(formatSiteVersion("1.3.0", text), "1.3.0 beta");
            assert.strictEqual(formatSiteVersion("1.3.0-rc.1", text), "1.3.0-rc.1");
            assert.strictEqual(formatSiteVersion("1.2.1", text), "1.2.1");
        }
    });
    scenario("the website footer shows the release label in both languages", () => {
        const siteVersion = formatSiteVersion(version);
        for (const lang of ["en", "zh"]) {
            const homepage = JSDOM.fragment(home(lang, siteVersion));
            const label = "v" + siteVersion;
            assert.strictEqual(homepage.querySelector(".footer p").textContent, "EmberProbe " + label);
        }
    });
    scenario("every chapter has its recording and matching steps", testChaptersMatchRecordings);
    scenario(
        "Agent clients have local logos and both languages show the complete MCP catalogue",
        testAgentCapabilities
    );
    await scenario("clip posters and video are lazy, with one active recording", testClipPlayback);
    scenario("the font subset covers both languages", testFontsCoverPages);
    scenario("install redirect pages launch VS Code on desktop and keep fallbacks", testInstallRedirect);
    await scenario("preview serves project paths and rejects invalid paths", testServer);
    console.log("Website regressions passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
