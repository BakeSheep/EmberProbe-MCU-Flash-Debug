"use strict";

const assert = require("assert");
const { getModernWebviewContent } = require("../src/modernView");
const { render } = require("./helpers/render-webview");
const { loadProvider } = require("./helpers/load-provider");

const html = getModernWebviewContent({}, "en");
// OpenOCD problems are a notice in the global slot; a ready OpenOCD shows nothing.
const openocdShown = (document) => !!document.querySelector('#noticeGlobal [data-notice-id="openocd"]');
const first = render(html);
let saved;
try {
    assert.strictEqual(openocdShown(first.document), false, "unknown OpenOCD status does not flash a checking notice");
    first.send({ type: "openocdStatus", state: "ready", key: "oc.ready", result: { lines: ["verbose log"] } });
    assert.strictEqual(openocdShown(first.document), false);
    saved = first.getState();
    assert.ok(!Object.hasOwn(saved.sidebarStatus.openocd, "result"), "cache only the visible OpenOCD state");
    first.assertHealthy();
} finally {
    first.close();
}

const restored = render(html, saved);
let missing;
try {
    assert.strictEqual(
        openocdShown(restored.document),
        false,
        "ready status survives document recreation before host replies"
    );
    restored.send({ type: "setLang", lang: "zh" });
    assert.strictEqual(openocdShown(restored.document), false, "language refresh preserves the cached ready status");
    restored.send({ type: "openocdStatus", state: "missing", key: "oc.notFound", canInstall: true });
    assert.strictEqual(openocdShown(restored.document), true, "a new missing result remains visible");
    const notice = restored.document.querySelector('[data-notice-id="openocd"]');
    assert.ok(notice.classList.contains("notice--warning"));
    assert.deepStrictEqual(
        Array.from(notice.querySelectorAll(".notice-action"), (button) => button.textContent.trim()),
        ["选择路径", "重新检测"],
        "even legacy statuses with canInstall must only offer path selection and recheck"
    );
    notice.querySelector(".notice-action.primary").click();
    assert.deepStrictEqual(restored.messages.at(-1), { type: "openocdAction", action: "select" });
    notice.querySelectorAll(".notice-action")[1].click();
    assert.deepStrictEqual(restored.messages.at(-1), { type: "openocdAction", action: "check" });
    missing = restored.getState();
} finally {
    restored.close();
}

const failed = render(html, missing);
try {
    assert.strictEqual(openocdShown(failed.document), true);
    failed.send({ type: "setLang", lang: "en" });
    failed.send({ type: "openocdStatus", state: "preparing", key: "oc.preparing" });
    const preparation = failed.document.querySelector('[data-notice-id="openocd"]');
    assert.ok(preparation.classList.contains("notice--busy"));
    assert.match(preparation.textContent, /Preparing bundled OpenOCD/);
    assert.strictEqual(preparation.querySelectorAll(".notice-action").length, 0);
    failed.send({ type: "openocdStatus", state: "checking", key: "oc.checking" });
    assert.ok(
        failed.document.querySelector('[data-notice-id="openocd"]').classList.contains("notice--busy"),
        "explicit rechecks still show progress"
    );
    failed.assertHealthy();
} finally {
    failed.close();
}
const Provider = loadProvider();
const provider = Object.create(Provider.prototype);
const environmentMessages = [],
    checks = [];
let onVisibility,
    onDispose,
    disposed = false;
const view = {
    visible: false,
    webview: {
        postMessage: (message) => environmentMessages.push(message),
        onDidReceiveMessage: () => ({ dispose() {} })
    },
    onDidChangeVisibility: (callback) => {
        onVisibility = callback;
        return {
            dispose: () => {
                disposed = true;
            }
        };
    },
    onDidDispose: (callback) => {
        onDispose = callback;
    }
};
Object.assign(provider, {
    _context: { workspaceState: { get: () => "configured" } },
    _webviewRenders: new WeakMap(),
    _openOcdStatusService: { status: { state: "ready" } },
    _lastAgentAccess: { enabled: true },
    _legacySkillsCleanup: { refresh: async () => checks.push("legacy cleanup") },
    getModernWebviewContent: () => "",
    _renderWebview: async () => {},
    updateView: async () => {},
    refreshOpenOcdStatus: (checking) => checks.push(checking)
});
provider.resolveWebviewView(view);
onVisibility();
assert.strictEqual(environmentMessages.length, 0, "do not replay into a hidden view");
view.visible = true;
onVisibility();
assert.deepStrictEqual(environmentMessages, [
    { type: "openocdStatus", state: "ready" },
    { type: "agentAccess", enabled: true }
]);
assert.deepStrictEqual(checks, [false, "legacy cleanup"], "revalidate quietly without resetting the document");
onDispose();
assert.strictEqual(disposed, true);
assert.strictEqual(provider._webviewView, null);
console.log("Sidebar status restoration, visibility synchronization regressions passed");
