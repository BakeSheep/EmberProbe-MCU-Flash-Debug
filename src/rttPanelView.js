"use strict";
const { STRINGS, t, normalizeLang, jsonForScript } = require("./i18n");
const { loadWebviewAsset, loadWebviewStyles } = require("./webviewTemplate");
const { loadRttXtermAssets } = require("./rttPanelXtermBundle");
const rttPanelCss = loadWebviewStyles("rttPanel");
const rttPanelRenderer = loadWebviewAsset("rttPanel", "renderer.js");
const rttPanelI18nJson = jsonForScript(STRINGS);

// The bottom panel's RTT terminal: channel tabs, xterm.js output area with find overlay, and input box below it.
function getRttPanelContent(lang) {
    const L = normalizeLang(lang);
    const tr = (key, params) => t(L, key, params);
    const xterm = loadRttXtermAssets();
    return `<!doctype html><html lang="${L === "zh" ? "zh-CN" : "en"}"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';font-src data:;script-src 'unsafe-inline';style-src 'unsafe-inline';">
<title>${tr("rtt.panel.title")}</title><style>
${xterm.css}
${rttPanelCss}
</style></head><body>
<div class="tabs" id="tabs" role="tablist" hidden></div>
<div class="output-shell" id="outputShell">
<div class="search-bar" id="searchBar" role="search" hidden>
<input id="searchInput" type="text" spellcheck="false" autocomplete="off" placeholder="${tr("rtt.search.placeholder")}" aria-label="${tr("rtt.search.placeholder")}">
<span class="search-count" id="searchCount" aria-live="polite"></span>
<button type="button" class="search-opt" id="searchCase" aria-pressed="false" title="${tr("rtt.search.caseSensitive")}" aria-label="${tr("rtt.search.caseSensitive")}">Aa</button>
<button type="button" class="search-opt" id="searchWord" aria-pressed="false" title="${tr("rtt.search.wholeWord")}" aria-label="${tr("rtt.search.wholeWord")}">ab</button>
<button type="button" class="search-opt" id="searchRegex" aria-pressed="false" title="${tr("rtt.search.regex")}" aria-label="${tr("rtt.search.regex")}">.*</button>
<button type="button" class="search-nav" id="searchPrev" title="${tr("rtt.search.prev")}" aria-label="${tr("rtt.search.prev")}">↑</button>
<button type="button" class="search-nav" id="searchNext" title="${tr("rtt.search.next")}" aria-label="${tr("rtt.search.next")}">↓</button>
<button type="button" class="search-nav" id="searchClose" title="${tr("rtt.search.close")}" aria-label="${tr("rtt.search.close")}">×</button>
</div>
<div class="output" id="output" role="log" aria-label="${tr("rtt.panel.title")}"><div class="empty" id="empty" data-i18n="rtt.panel.empty">${tr("rtt.panel.empty")}</div><div class="terminal-host" id="terminalHost"></div></div>
</div>
<div class="input-error" id="inputError" role="alert" hidden></div>
<form class="input-row" id="inputRow" autocomplete="off"><span class="prompt" aria-hidden="true">›</span><input id="input" type="text" disabled spellcheck="false" placeholder="${tr("rtt.input.notRunning")}" aria-label="${tr("rtt.input.placeholder")}"></form>
<div class="raw-hint" id="rawHint" hidden data-i18n="rtt.panel.rawHint">${tr("rtt.panel.rawHint")}</div>
<script>window.__LANG__=${jsonForScript(L)};window.__I18N__=${rttPanelI18nJson};</script>
<script>
${xterm.js}
</script>
<script>
${rttPanelRenderer}
</script></body></html>`;
}

module.exports = { getRttPanelContent };
