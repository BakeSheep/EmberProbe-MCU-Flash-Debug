"use strict";

const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const { render } = require("./helpers/render-webview");
const { getModernWebviewContent } = require("../src/modernView");
const { loadProvider } = require("./helpers/load-provider");

(async () => {
    for (const lang of ["zh", "en"]) {
        const value = "C:\\工程 <test>\\demo.ioc2";
        const view = render(getModernWebviewContent({ iocPath: value }, lang));
        try {
            view.assertHealthy();
            const button = view.document.querySelector('#otherConfig [data-command="mcu-vscode.selectIoc"]');
            assert(button);
            assert(button.textContent.includes(".ioc2"));
            assert.strictEqual(button.querySelector("small").title, value);
            button.click();
            assert.strictEqual(view.messages.at(-1).cmd, "mcu-vscode.selectIoc");
            const icons = [view.document.querySelector("#svdSelect svg"), button.querySelector("svg")];
            assert.strictEqual(new Set(icons.map((icon) => icon.innerHTML)).size, 2);
        } finally {
            view.window.close();
        }
    }
    let scans = 0;
    const Provider = loadProvider(
        {
            window: { showInformationMessage() {}, showWarningMessage() {} },
            workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) }
        },
        {
            "./autoDetect": { detectWorkspace: async () => ({}) }
        }
    );
    const provider = Object.create(Provider.prototype);
    provider._debugBridge = { hasAnySession: false };
    provider._cubemxConfiguration = {
        detectIoc: async ({ interactive }) => {
            scans++;
            return interactive ? "demo.ioc" : "demo.ioc2";
        }
    };
    provider._context = { workspaceState: { get: () => "", update: async () => {} } };
    provider.updateView = () => {};
    provider._t = (key) => key;
    await provider.runAutoDetect(false);
    assert.strictEqual(scans, 1, "background auto-configuration scans for an unambiguous project without prompting");
    await provider.runAutoDetect(true);
    assert.strictEqual(scans, 2);
    await scenario("Show the selected generator status in Other Configuration", async () => {
        provider._cubemxConfiguration.status = "legacy missing";
        provider._cubemxConfiguration.status2 = "CubeMX2 ready";
        for (const [file, expected] of [
            ["demo.ioc2", "CubeMX2 ready"],
            ["demo.ioc", "legacy missing"]
        ]) {
            provider._context.workspaceState.get = (key) => (key === "mcu.iocPath" ? file : "");
            const view = render(provider.getModernWebviewContent());
            try {
                view.assertHealthy();
                assert.strictEqual(view.document.querySelector("#otherConfig .cubemx-status").textContent, expected);
            } finally {
                view.window.close();
            }
        }
    });

    console.log("CubeMX sidebar and startup detection tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
