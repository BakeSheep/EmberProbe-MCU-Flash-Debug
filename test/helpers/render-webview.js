"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { pathToFileURL } = require("url");
const { JSDOM, VirtualConsole } = require("jsdom");
const assert = require("assert");
const { STRINGS, jsonForScript } = require("../../src/i18n");
const { WEBVIEW_ROOT, rendererPrelude } = require("../../src/webviewTemplate");

const I18N_ASSIGNMENT = `window.__I18N__=${jsonForScript(STRINGS)};`;

// The views inline each page script as one block of concatenated files. Coverage cannot map code in an inline block
// back to its source, so render() runs a known block file by file instead, each under its own name. One compiled
// script per file is shared by every page that runs it.
const PAGE_SCRIPTS = [
    ...["sidebar", "liveWatch", "rttPanel"].map((area) => [...rendererPrelude(area), [area, "renderer.js"]]),
    [["liveWatch", "viewport.js"]]
].map((files) => {
    const sources = files.map(([dir, name]) => path.join(WEBVIEW_ROOT, dir, name));
    const texts = sources.map((file) => fs.readFileSync(file, "utf8"));
    // Matches how loadWebviewAsset joins a renderer's prelude.
    const text = texts.length > 1 ? texts.slice(0, -1).join("\n") + "\n" + texts.at(-1) : texts[0];
    let compiled;
    return {
        text,
        scripts: () =>
            (compiled ??= sources.map(
                (file, index) => new vm.Script(texts[index], { filename: pathToFileURL(file).href })
            ))
    };
});

// Takes the known page script blocks out of the markup, in document order. They must be the last scripts on the page,
// since they run once parsing is done.
function splitPageScripts(html) {
    const found = [];
    for (const page of PAGE_SCRIPTS) {
        const at = html.indexOf(page.text);
        if (at < 0) continue;
        const open = html.lastIndexOf("<script", at);
        const close = html.indexOf("</script>", at + page.text.length);
        const before = html.slice(html.indexOf(">", open) + 1, at);
        const after = html.slice(at + page.text.length, close);
        if (open < 0 || close < 0 || before.trim() || after.trim()) continue;
        found.push({ page, start: open, end: close + "</script>".length });
    }
    found.sort((a, b) => a.start - b.start);
    let markup = html;
    for (const { start, end } of [...found].reverse()) markup = markup.slice(0, start) + markup.slice(end);
    if (found.length && markup.indexOf("<script", found[0].start) >= 0)
        throw new Error("render(): an inline script follows the page scripts, which run after parsing");
    return { markup, pages: found.map(({ page }) => page) };
}

function stripHeadStyles(html) {
    const headEnd = html.indexOf("</head>");
    if (headEnd < 0) return html;
    return html.slice(0, headEnd).replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "") + html.slice(headEnd);
}

function stripInlineI18n(html) {
    const index = html.indexOf(I18N_ASSIGNMENT);
    if (index < 0) return { markup: html, injectI18n: false };
    return {
        markup: html.slice(0, index) + html.slice(index + I18N_ASSIGNMENT.length),
        injectI18n: true
    };
}

const activeViews = new Set();

function closeAll() {
    for (const view of [...activeViews]) {
        try {
            view.close();
        } catch {
            /* Ignore already-closed JSDOM windows. */
        }
    }
    activeViews.clear();
}

function render(html, initialState = {}, options = {}) {
    let uiState = JSON.parse(JSON.stringify(initialState));
    const messages = [],
        errors = [];
    const windowTimeouts = new Set();
    const windowIntervals = new Set();
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", (error) => {
        if (error.type !== "css parsing") errors.push(error);
    });
    const split = splitPageScripts(String(html));
    const strippedCss = options.keepStyles ? split.markup : stripHeadStyles(split.markup);
    const { markup, injectI18n } = stripInlineI18n(strippedCss);
    const { pages } = split;
    const dom = new JSDOM(markup, {
        url: options.url,
        runScripts: "dangerously",
        pretendToBeVisual: true,
        virtualConsole,
        beforeParse(window) {
            if (injectI18n) window.__I18N__ = STRINGS;
            window.acquireVsCodeApi = () => ({
                postMessage: (message) => messages.push(JSON.parse(JSON.stringify(message))),
                getState: () => JSON.parse(JSON.stringify(uiState)),
                setState: (state) => {
                    uiState = JSON.parse(JSON.stringify(state));
                }
            });
            window.ResizeObserver = class {
                observe() {}
                unobserve() {}
                disconnect() {}
            };
            if (!window.matchMedia) {
                window.matchMedia = () => ({
                    matches: false,
                    addEventListener() {},
                    removeEventListener() {},
                    addListener() {},
                    removeListener() {}
                });
            }
            window.requestAnimationFrame = () => 1;
            window.cancelAnimationFrame = () => {};
            window.HTMLCanvasElement.prototype.getContext = (kind) =>
                kind === "2d"
                    ? new Proxy(
                          {},
                          {
                              get: (_target, key) =>
                                  key === "measureText"
                                      ? (text) => ({ width: String(text).length * 7 })
                                      : key === "createLinearGradient"
                                        ? () => ({ addColorStop() {} })
                                        : () => {}
                          }
                      )
                    : null;
            // A FakeClock in options.clock drives the page's timeouts and both clocks instead of real time.
            if (options.clock) {
                window.setTimeout = (fn, ms = 0, ...args) => options.clock.schedule(() => fn(...args), ms);
                window.clearTimeout = (id) => options.clock.cancel(id);
                window.Date.now = () => options.clock.now();
                window.performance.now = () => options.clock.now();
            } else {
                const origSetTimeout = window.setTimeout.bind(window);
                const origClearTimeout = window.clearTimeout.bind(window);
                const origSetInterval = window.setInterval.bind(window);
                const origClearInterval = window.clearInterval.bind(window);
                window.setTimeout = (fn, ms, ...args) => {
                    const id = origSetTimeout(() => {
                        windowTimeouts.delete(id);
                        if (typeof fn === "function") fn(...args);
                    }, ms);
                    windowTimeouts.add(id);
                    return id;
                };
                window.clearTimeout = (id) => {
                    windowTimeouts.delete(id);
                    return origClearTimeout(id);
                };
                window.setInterval = (fn, ms, ...args) => {
                    const id = origSetInterval(fn, ms, ...args);
                    windowIntervals.add(id);
                    return id;
                };
                window.clearInterval = (id) => {
                    windowIntervals.delete(id);
                    return origClearInterval(id);
                };
            }
            // Lets a test replace window globals (e.g. timers) before page scripts run.
            if (options.beforeParse) options.beforeParse(window);
        }
    });
    const context = dom.getInternalVMContext();
    // Like the inline block it replaces, a page script stops at its first uncaught error.
    for (const page of pages) {
        try {
            for (const script of page.scripts()) script.runInContext(context);
        } catch (error) {
            errors.push(error);
        }
    }
    if (options.extraScripts) {
        try {
            for (const script of options.extraScripts) script.runInContext(context);
        } catch (error) {
            errors.push(error);
        }
    }
    let closed = false;
    const view = {
        window: dom.window,
        document: dom.window.document,
        messages,
        getState: () => JSON.parse(JSON.stringify(uiState)),
        send(message) {
            dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: message }));
            assert.deepStrictEqual(errors, []);
        },
        assertHealthy() {
            assert.deepStrictEqual(errors, []);
        },
        close() {
            if (closed) return;
            closed = true;
            activeViews.delete(view);
            for (const id of windowTimeouts) clearTimeout(id);
            windowTimeouts.clear();
            for (const id of windowIntervals) clearInterval(id);
            windowIntervals.clear();
            dom.window.close();
        }
    };
    activeViews.add(view);
    return view;
}
// Same arguments as render, followed by the test body.
function withView(...args) {
    const run = args.pop();
    const view = render(...args);
    return require("./scenario").withCleanup(
        () => run(view),
        () => view.close()
    );
}

module.exports = { withView, render, closeAll };
