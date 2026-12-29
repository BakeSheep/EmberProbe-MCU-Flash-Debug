"use strict";
const crypto = require("crypto");

function createNonce() {
    return crypto.randomBytes(18).toString("base64url");
}

function escapeAttribute(value) {
    return String(value).replace(
        /[&"<]/g,
        (character) =>
            ({
                "&": "&amp;",
                '"': "&quot;",
                "<": "&lt;"
            })[character]
    );
}

// Each document owns its resources, even across windows sharing global storage.
async function prepareWebviewHtml(options) {
    const { webview, scope } = options;
    let html = String(options.html || "");
    const nonce = createNonce();
    let styleCount = 0;
    let scriptCount = 0;
    const blocks = [];
    html = html.replace(/<(style|script)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi, (_match, tag, content) => {
        const kind = tag.toLowerCase();
        if (kind === "style") styleCount++;
        else scriptCount++;
        const block = `<${kind} nonce="${nonce}">${content}</${kind}>`;
        // Keep CSS and JavaScript out of markup validation and CSP rewriting.
        return `<!--${nonce}:${blocks.push(block) - 1}-->`;
    });

    if (!styleCount || !scriptCount) {
        throw Object.assign(new Error(`Webview ${scope} did not contain extractable style and script blocks`), {
            code: "WEBVIEW_ASSET_EXTRACTION_FAILED",
            scope
        });
    }

    // Fail closed on markup the regex extractor cannot fully account for. A script body
    // holding a literal </script> truncates the lazy match and leaks the tail past the
    // nonce tag; a non-standard <stylesheet> block is never extracted; inline on*/style
    // attributes execute despite the CSP. Reject all three instead of shipping broken HTML.
    if (/<\/?(?:style|script)/i.test(html) || /\son\w+\s*=/i.test(html) || /\sstyle\s*=/i.test(html)) {
        throw Object.assign(new Error(`Webview ${scope} contained markup that failed CSP hardening`), {
            code: "WEBVIEW_ASSET_EXTRACTION_FAILED",
            scope
        });
    }

    const sources = `'nonce-${nonce}'`;
    const csp =
        [
            "default-src 'none'",
            "font-src data:",
            `img-src ${webview.cspSource} data:`,
            `script-src ${sources}`,
            `style-src ${sources}`
        ].join(";") + ";";
    const meta = `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">`;
    // Replace the first CSP meta with the authoritative policy and drop every other one, so
    // an injected duplicate such as `default-src *; script-src 'unsafe-inline'` cannot survive.
    let cspInjected = false;
    html = html.replace(/<meta\s+http-equiv=["']Content-Security-Policy["'][^>]*>/gi, () => {
        if (cspInjected) return "";
        cspInjected = true;
        return meta;
    });
    if (!cspInjected) html = html.replace(/<head>/i, `<head>${meta}`);
    html = html.replace(new RegExp(`<!--${nonce}:([0-9]+)-->`, "g"), (_, index) => blocks[index]);
    return { html, nonce, styleCount, scriptCount };
}

module.exports = { createNonce, prepareWebviewHtml };
