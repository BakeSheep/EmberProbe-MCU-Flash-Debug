"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { JSDOM } = require("jsdom");
const { render } = require("./helpers/render-webview");
const { scenario } = require("./helpers/scenario");
const modernView = require("../src/modernView");
const liveWatchView = require("../src/liveWatchView");
const rttPanelView = require("../src/rttPanelView");
const { prepareWebviewHtml } = require("../src/webviewAssets");

for (const file of [
    "../src/webview/sidebar/app.css",
    "../src/webview/sidebar/renderer.js",
    "../src/webview/liveWatch/app.css",
    "../src/webview/liveWatch/viewport.js",
    "../src/webview/liveWatch/chartTransport.js",
    "../src/webview/liveWatch/renderer.js",
    "../src/webview/rttPanel/app.css",
    "../src/webview/rttPanel/links.js",
    "../src/webview/rttPanel/terminalEngine.js",
    "../src/webview/rttPanel/searchBar.js",
    "../src/webview/rttPanel/renderer.js"
]) {
    assert.ok(fs.statSync(path.resolve(__dirname, file)).size > 100, `${file} must be a real webview asset`);
}

(async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-webview-assets-"));
    try {
        const assetRootUri = { scheme: "file", fsPath: temp, path: "/global-storage/webview-assets" };
        const webview = { cspSource: "vscode-webview://test" };
        await scenario(
            "The sidebar starts with working styles and scripts even if storage is unavailable",
            async () => {
                const blocked = path.join(temp, "not-a-directory");
                fs.writeFileSync(blocked, "blocked");
                const options = {
                    html: modernView.getModernWebviewContent({ version: "0.9.8" }, "zh"),
                    webview,
                    assetRootUri: { ...assetRootUri, fsPath: blocked },
                    scope: "sidebar"
                };
                const result = await prepareWebviewHtml(options);
                const doc = new JSDOM(result.html).window.document;
                try {
                    assert.strictEqual(doc.querySelector("link[rel=stylesheet],script[src]"), null);
                    assert.strictEqual(doc.querySelectorAll("script").length, 2);
                    const style = doc.querySelector("style");
                    assert.ok(style.textContent.includes(".mark svg"));
                    assert.ok(style.textContent.includes("url(data:font/woff2;base64,"));
                    const policy = doc.querySelector('meta[http-equiv="Content-Security-Policy"]').content;
                    assert.ok(!policy.includes("unsafe-inline"));
                    for (const tag of ["script", "style"]) {
                        assert.ok(policy.includes(`${tag}-src 'nonce-${result.nonce}';`));
                        for (const block of doc.querySelectorAll(tag)) assert.strictEqual(block.nonce, result.nonce);
                    }
                    assert.notStrictEqual((await prepareWebviewHtml(options)).nonce, result.nonce);
                } finally {
                    doc.defaultView.close();
                }
                const view = render(result.html, {}, { keepStyles: true });
                try {
                    view.assertHealthy();
                    assert.ok(view.messages.some((m) => m.type === "initCheck"));
                    assert.equal(view.window.getComputedStyle(view.document.querySelector(".mark")).width, "24px");
                } finally {
                    view.close();
                }
            }
        );
        const cases = [
            ["live", liveWatchView.getLiveWatchContent({}, "en")],
            ["rttPanel", rttPanelView.getRttPanelContent("en")]
        ];
        for (const [scope, source] of cases) {
            const result = await prepareWebviewHtml({
                html: source,
                webview,
                assetRootUri,
                scope
            });
            assert.ok(result.styleCount >= 1);
            assert.ok(result.scriptCount >= 1);
            const dom = new JSDOM(result.html);
            try {
                const doc = dom.window.document;
                assert.strictEqual(doc.querySelector("script[src],link[rel=stylesheet]"), null);
                const policy = new Map(
                    doc
                        .querySelector('meta[http-equiv="Content-Security-Policy"]')
                        .content.split(";")
                        .map((part) => part.trim().split(/\s+/))
                        .map(([key, ...values]) => [key, values])
                );
                assert.deepStrictEqual(policy.get("default-src"), ["'none'"]);
                scenario(`${scope} embeds both WOFF2 faces in the document without network access`, () => {
                    assert.deepStrictEqual(policy.get("font-src"), ["data:"]);
                    const css = doc.querySelector("style").textContent;
                    for (const font of ["inter", "source-code-pro"]) {
                        const bytes = fs.readFileSync(path.resolve(__dirname, "../src/webview/fonts", font + ".woff2"));
                        assert.strictEqual(bytes.toString("ascii", 0, 4), "wOF2");
                        assert.ok(css.includes("url(data:font/woff2;base64," + bytes.toString("base64") + ")"));
                    }
                });
                assert.ok(![...policy.values()].flat().includes("'unsafe-inline'"));
                assert.ok(policy.get("script-src").includes(`'nonce-${result.nonce}'`));
                assert.ok(policy.get("style-src").includes(`'nonce-${result.nonce}'`));
                for (const block of doc.querySelectorAll("script,style")) {
                    assert.ok(block.textContent.length);
                    assert.strictEqual(block.nonce, result.nonce);
                }
            } finally {
                dom.window.close();
            }
        }
        await scenario("Two windows with the same scope never reuse or prune shared files", async () => {
            const blocked = path.join(temp, "not-a-directory");
            for (const [scope, html] of cases) {
                const options = { scope, html, webview, assetRootUri: { fsPath: blocked } };
                const [a, b] = await Promise.all([prepareWebviewHtml(options), prepareWebviewHtml(options)]);
                assert.notEqual(a.nonce, b.nonce);
                assert.equal(a.html.replaceAll(a.nonce, b.nonce), b.html);
            }
            assert.deepEqual(fs.readdirSync(temp), ["not-a-directory"]);
        });
        await assert.rejects(() => prepareWebviewHtml({ webview, scope: "empty", html: "<head></head>" }), {
            code: "WEBVIEW_ASSET_EXTRACTION_FAILED"
        });
        console.log("Webview asset and CSP tests passed");
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});

// CSP build hardening: malformed or malicious markup fails closed, leaving exactly one authoritative CSP meta.
(async () => {
    const webview = { cspSource: "vscode-webview://test" };
    const base = `<head><style>body{color:red}</style></head><body><script>var a=1;</script></body>`;

    // (1) A second injected CSP meta must not survive; only the authoritative meta remains.
    const twoMeta =
        `<head>` +
        `<meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'self'">` +
        `<meta http-equiv="Content-Security-Policy" content="default-src *;script-src 'unsafe-inline'">` +
        `<style>body{color:red}</style></head><body><script>var a=1;</script></body>`;
    const result = await prepareWebviewHtml({
        html: twoMeta,
        webview,
        scope: "csp-two"
    });
    const metas = result.html.match(/<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>/gi) || [];
    assert.strictEqual(metas.length, 1, "exactly one authoritative CSP meta must remain");
    assert.ok(!/default-src\s+\*/i.test(result.html), "injected permissive CSP must be removed");
    assert.ok(!/'unsafe-inline'/i.test(result.html), "no policy may retain 'unsafe-inline'");

    // (2) "</script>" inside a script body must not leak markup outside the nonce script tag.
    await assert.rejects(
        () =>
            prepareWebviewHtml({
                html: base.replace("var a=1;", 'var s="</script>";var b=2;'),
                webview,
                scope: "csp-script"
            }),
        { code: "WEBVIEW_ASSET_EXTRACTION_FAILED" },
        "stray </script> must fail closed"
    );

    // (3) Non-standard <stylesheet> blocks must not pass through unchanged.
    await assert.rejects(
        () =>
            prepareWebviewHtml({
                html: base.replace("<body>", "<body><stylesheet>RAW</stylesheet>"),
                webview,
                scope: "csp-stylesheet"
            }),
        { code: "WEBVIEW_ASSET_EXTRACTION_FAILED" },
        "<stylesheet> must fail closed"
    );

    // (4) Inline event handlers / style attributes must not survive externalization.
    await assert.rejects(
        () =>
            prepareWebviewHtml({
                html: base.replace("<body>", '<body><div onclick="alert(1)" style="x:y">z</div>'),
                webview,
                scope: "csp-inline"
            }),
        { code: "WEBVIEW_ASSET_EXTRACTION_FAILED" },
        "inline on*/style attributes must fail closed"
    );

    console.log("Webview CSP hardening tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
