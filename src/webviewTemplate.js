"use strict";

const fs = require("fs");
const path = require("path");

const cache = new Map();

// Webview assets are served from src/webview, which the package ships as is, so tests, the mockup and the installed
// extension run the same scripts. __dirname is src in development and dist when bundled; both resolve to src/webview.
const WEBVIEW_ROOT = path.join(__dirname, "..", "src", "webview");

function loadWebviewAsset(area, name) {
    const key = `${area}/${name}`;
    if (cache.has(key)) return cache.get(key);
    const file = path.join(WEBVIEW_ROOT, area, name);
    if (!fs.existsSync(file)) throw new Error(`Missing webview asset: ${key}`);
    let content = (name === "renderer.js" ? loadRendererPrelude(area) : "") + fs.readFileSync(file, "utf8");
    // Styles are relocated to per-panel storage. Keep the fonts local to the cached stylesheet
    // so that VS Code, JCEF and the standalone mockup need no extra resource roots.
    if (name === "typography.css") {
        content = content.replace(/url\(fonts\/([a-z-]+\.woff2)\)/g, (_, font) => {
            const data = fs.readFileSync(path.join(WEBVIEW_ROOT, "fonts", font), "base64");
            return `url(data:font/woff2;base64,${data})`;
        });
    }
    cache.set(key, content);
    return content;
}

function loadWebviewStyles(area) {
    const shared = area === "rttPanel" ? [] : ["notice.css", "rangeInput.css"];
    return [
        loadWebviewAsset("", "typography.css"),
        ...shared.map((name) => loadWebviewAsset("", name)),
        loadWebviewAsset(area, "app.css")
    ].join("\n");
}

const SHARED_PRELUDE = [
    "pageZoom.js",
    "notice.js",
    "elfDiagnostics.js",
    "runtimeWatchPath.js",
    "variableNotices.js",
    "runtime.js",
    "valueTree.js",
    "symbolPicker.js",
    "messages.js",
    "cardReorder.js"
];
const PAGE_PRELUDE = {
    sidebar: [
        "configuration.js",
        "chipView.js",
        "probeCard.js",
        "memoryView.js",
        "bootloaderView.js",
        "openocdCard.js",
        "kittyLinkView.js",
        "peripherals.js",
        "rtt.js",
        "rtos.js",
        "watchWrites.js",
        "writeList.js",
        "mcpClientIcons.js",
        "agentControls.js",
        "dataBreakpoints.js",
        "easterEgg.js"
    ],
    rttPanel: ["links.js", "terminalEngine.js", "searchBar.js"],
    liveWatch: [
        "seriesStyles.js",
        "analysisState.js",
        "chartInspection.js",
        "seriesGain.js",
        "chartPrimitives.js",
        "chartViewportController.js",
        "chartHistoryViewport.js",
        "chartControls.js",
        "chartTransport.js",
        "fftKernel.js",
        "fftEngine.js",
        "fftAnalysis.js",
        "fftCsv.js",
        "fftChart.js",
        "fftHud.js",
        "fftController.js",
        "backgroundIcon.js",
        "backgroundIconController.js",
        "chart.js",
        "samplingRateMotion.js",
        "samplingSpeedControl.js",
        "panelLayout.js",
        "frequencyControl.js",
        "importDialog.js",
        "exportDialog.js",
        "variableEntry.js"
    ]
};

// The modules a page's renderer.js runs after, in load order, as [area, name] pairs.
function rendererPrelude(area) {
    if (!Object.hasOwn(PAGE_PRELUDE, area)) throw new Error(`Unknown webview page: ${area}`);
    return [...SHARED_PRELUDE.map((name) => ["", name]), ...PAGE_PRELUDE[area].map((name) => [area, name])];
}

function loadRendererPrelude(area) {
    return (
        rendererPrelude(area)
            .map(([dir, name]) => loadWebviewAsset(dir, name))
            .join("\n") + "\n"
    );
}
module.exports = { WEBVIEW_ROOT, loadWebviewAsset, loadWebviewStyles, rendererPrelude };
