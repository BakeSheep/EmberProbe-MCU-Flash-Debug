"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { JSDOM } = require("jsdom");
const { scenario } = require("./helpers/scenario");
const modernView = require("../src/modernView");
const liveWatchView = require("../src/liveWatchView");
const rttPanelView = require("../src/rttPanelView");
const { externalizeWebviewHtml, pruneWebviewAssets } = require("../src/webviewAssets");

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
        const joinedUris = [];
        const vscode = {
            Uri: {
                joinPath: (root, name) => {
                    assert.strictEqual(root, assetRootUri, "asset URIs must preserve the authorized root URI");
                    const uri = { scheme: root.scheme, fsPath: path.join(root.fsPath, name), root };
                    joinedUris.push(uri);
                    return uri;
                }
            }
        };
        const webview = {
            cspSource: "vscode-webview://test",
            asWebviewUri: (uri) => {
                assert.strictEqual(uri.root, assetRootUri, "served assets must derive from localResourceRoots");
                return { toString: () => `vscode-resource:/${path.basename(uri.fsPath)}` };
            }
        };
        const cases = [
            ["sidebar", modernView.getModernWebviewContent({ elf: "", debugger: "", mcu: "", svd: "" }, "en")],
            ["live", liveWatchView.getLiveWatchContent({}, "en")],
            ["rttPanel", rttPanelView.getRttPanelContent("en")]
        ];
        for (const [scope, source] of cases) {
            const result = await externalizeWebviewHtml({
                html: source,
                webview,
                vscode,
                assetRootUri,
                scope
            });
            assert.ok(result.styleCount >= 1);
            assert.ok(result.scriptCount >= 1);
            const dom = new JSDOM(result.html);
            try {
                const doc = dom.window.document;
                assert.strictEqual(doc.querySelector("style"), null);
                const policy = new Map(
                    doc
                        .querySelector('meta[http-equiv="Content-Security-Policy"]')
                        .content.split(";")
                        .map((part) => part.trim().split(/\s+/))
                        .map(([key, ...values]) => [key, values])
                );
                assert.deepStrictEqual(policy.get("default-src"), ["'none'"]);
                scenario(`${scope} embeds both WOFF2 faces in the external stylesheet without network access`, () => {
                    assert.deepStrictEqual(policy.get("font-src"), ["data:"]);
                    const file = path.basename(doc.querySelector('link[rel="stylesheet"]').href);
                    const css = fs.readFileSync(path.join(temp, file), "utf8");
                    for (const font of ["inter", "source-code-pro"]) {
                        const bytes = fs.readFileSync(path.resolve(__dirname, "../src/webview/fonts", font + ".woff2"));
                        assert.strictEqual(bytes.toString("ascii", 0, 4), "wOF2");
                        assert.ok(css.includes("url(data:font/woff2;base64," + bytes.toString("base64") + ")"));
                    }
                });
                assert.ok(![...policy.values()].flat().includes("'unsafe-inline'"));
                assert.ok(policy.get("script-src").includes(`'nonce-${result.nonce}'`));
                assert.ok(policy.get("style-src").includes(`'nonce-${result.nonce}'`));
                for (const script of doc.querySelectorAll("script")) {
                    assert.ok(script.src.startsWith("vscode-resource:/"));
                    assert.strictEqual(script.textContent, "");
                    assert.strictEqual(script.nonce, result.nonce);
                }
            } finally {
                dom.window.close();
            }
        }
        assert.ok(joinedUris.length >= 4, "all extracted assets must use Uri.joinPath");
        assert.ok(fs.readdirSync(temp).some((file) => file.endsWith(".css")));
        assert.ok(fs.readdirSync(temp).some((file) => file.endsWith(".js")));

        const originalReaddir = fs.promises.readdir;
        let scans = 0;
        fs.promises.readdir = async () => {
            scans++;
            throw new Error("cached render must not scan");
        };
        try {
            await externalizeWebviewHtml({ html: cases[0][1], webview, vscode, assetRootUri, scope: "sidebar" });
        } finally {
            fs.promises.readdir = originalReaddir;
        }
        assert.strictEqual(scans, 0, "identical renders must skip disk scanning");

        // Old hashed assets are removed after re-externalizing; other scopes and unrelated files are untouched
        const staleSidebar = path.join(temp, "sidebar-style-0-deadbeef.css");
        const staleOtherScope = path.join(temp, "live-style-0-deadbeef.css");
        const unrelated = path.join(temp, "notes.txt");
        fs.writeFileSync(staleSidebar, "old");
        fs.writeFileSync(staleOtherScope, "old");
        fs.writeFileSync(unrelated, "keep");
        await externalizeWebviewHtml({
            html: cases[0][1].replace("</style>", "/* updated asset */</style>"),
            webview,
            vscode,
            assetRootUri,
            scope: "sidebar"
        });
        assert.ok(!fs.existsSync(staleSidebar), "stale assets of the same scope must be pruned");
        assert.ok(fs.existsSync(staleOtherScope), "assets of other scopes must be preserved");
        assert.ok(fs.existsSync(unrelated), "unrelated files must be preserved");
        assert.ok(
            fs.readdirSync(temp).some((file) => file.startsWith("sidebar-")),
            "current sidebar assets must survive pruning"
        );
        for (const scope of ["live-watch-1", "live-watch-2", "live-watch-1"]) {
            await externalizeWebviewHtml({ html: cases[1][1], webview, vscode, assetRootUri, scope });
        }
        for (const scope of ["live-watch-1", "live-watch-2"])
            assert.ok(fs.readdirSync(temp).some((file) => file.startsWith(scope + "-")));
        // Disposal queues behind an in-flight render, then invalidates its asset cache.
        const options = { html: cases[1][1], webview, vscode, assetRootUri, scope: "disposable" };
        await Promise.all([externalizeWebviewHtml(options), pruneWebviewAssets(temp, "disposable", new Set())]);
        assert.ok(!fs.readdirSync(temp).some((name) => name.startsWith("disposable-")));
        await externalizeWebviewHtml(options);
        assert.ok(fs.readdirSync(temp).some((name) => name.startsWith("disposable-")));
        await assert.rejects(() => externalizeWebviewHtml({ ...options, html: "<head></head>" }), {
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
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-webview-csp-"));
    try {
        const assetRootUri = { scheme: "file", fsPath: temp, path: "/global-storage/webview-assets" };
        const vscode = {
            Uri: {
                joinPath: (root, name) => ({ scheme: root.scheme, fsPath: path.join(root.fsPath, name), root })
            }
        };
        const webview = {
            cspSource: "vscode-webview://test",
            asWebviewUri: (uri) => ({ toString: () => `vscode-resource:/${path.basename(uri.fsPath)}` })
        };
        const base = `<head><style>body{color:red}</style></head><body><script>var a=1;</script></body>`;

        // (1) A second injected CSP meta must not survive; only the authoritative meta remains.
        const twoMeta =
            `<head>` +
            `<meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'self'">` +
            `<meta http-equiv="Content-Security-Policy" content="default-src *;script-src 'unsafe-inline'">` +
            `<style>body{color:red}</style></head><body><script>var a=1;</script></body>`;
        const result = await externalizeWebviewHtml({
            html: twoMeta,
            webview,
            vscode,
            assetRootUri,
            scope: "csp-two"
        });
        const metas = result.html.match(/<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>/gi) || [];
        assert.strictEqual(metas.length, 1, "exactly one authoritative CSP meta must remain");
        assert.ok(!/default-src\s+\*/i.test(result.html), "injected permissive CSP must be removed");
        assert.ok(!/'unsafe-inline'/i.test(result.html), "no policy may retain 'unsafe-inline'");

        // (2) "</script>" inside a script body must not leak markup outside the nonce script tag.
        await assert.rejects(
            () =>
                externalizeWebviewHtml({
                    html: base.replace("var a=1;", 'var s="</script>";var b=2;'),
                    webview,
                    vscode,
                    assetRootUri,
                    scope: "csp-script"
                }),
            { code: "WEBVIEW_ASSET_EXTRACTION_FAILED" },
            "stray </script> must fail closed"
        );

        // (3) Non-standard <stylesheet> blocks must not pass through unchanged.
        await assert.rejects(
            () =>
                externalizeWebviewHtml({
                    html: base.replace("<body>", "<body><stylesheet>RAW</stylesheet>"),
                    webview,
                    vscode,
                    assetRootUri,
                    scope: "csp-stylesheet"
                }),
            { code: "WEBVIEW_ASSET_EXTRACTION_FAILED" },
            "<stylesheet> must fail closed"
        );

        // (4) Inline event handlers / style attributes must not survive externalization.
        await assert.rejects(
            () =>
                externalizeWebviewHtml({
                    html: base.replace("<body>", '<body><div onclick="alert(1)" style="x:y">z</div>'),
                    webview,
                    vscode,
                    assetRootUri,
                    scope: "csp-inline"
                }),
            { code: "WEBVIEW_ASSET_EXTRACTION_FAILED" },
            "inline on*/style attributes must fail closed"
        );

        console.log("Webview CSP hardening tests passed");
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
