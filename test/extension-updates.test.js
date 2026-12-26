"use strict";
const assert = require("node:assert/strict");
const {
    ExtensionUpdates,
    latestRelease,
    queryGallery,
    OPEN_UPDATE_COMMAND
} = require("../src/services/extensionUpdates");
const { NoticeService } = require("../src/services/noticeService");
const { createSidebarHandler } = require("../src/controllers/sidebarRoutes");
const { getModernWebviewContent } = require("../src/modernView");
const { FakeClock } = require("./helpers/fake-clock");
const { render } = require("./helpers/render-webview");
const { scenario } = require("./helpers/scenario");

const HOUR = 3600000;
function release(version, targetPlatform = "linux-x64", engine = "^1.85.0") {
    return { version, targetPlatform, properties: [{ key: "Microsoft.VisualStudio.Code.Engine", value: engine }] };
}

function gallery(...versions) {
    const extension = { publisher: { publisherName: "BakeSheep" }, extensionName: "emberprobe", versions };
    return { results: [{ extensions: [extension] }] };
}

function fixture({ version = "0.9.9", uriScheme = "vscode", mode = 1, storage = new Map(), autoUpdate = false } = {}) {
    const clock = new FakeClock();
    const settings = { autoUpdate, autoCheckUpdates: true };
    const calls = [];
    const commands = [];
    const messages = [];
    const vscode = {
        env: { uriScheme },
        ExtensionMode: { Production: 1 },
        version: "1.100.0",
        workspace: { getConfiguration: () => ({ get: (key) => settings[key] }) },
        commands: { executeCommand: async (...args) => commands.push(args) }
    };
    const context = {
        extensionMode: mode,
        extension: { packageJSON: { version } },
        globalState: { get: (key) => storage.get(key), update: async (key, value) => storage.set(key, value) }
    };
    const view = { visible: true, webview: { postMessage: (message) => messages.push(message) } };
    const notices = new NoticeService({ vscode, t: (key) => key, view: () => view });
    const service = new ExtensionUpdates({
        vscode,
        context,
        clock,
        platform: "linux-x64",
        notices: () => notices,
        query: async (signal) => {
            calls.push(signal);
            return gallery(release("0.10.0"));
        }
    });
    return { clock, settings, storage, calls, commands, messages, view, notices, service, vscode };
}

(async () => {
    scenario("Select the newest compatible stable package and exclude numeric Marketplace prereleases", () => {
        const beta = release("2.0.0");
        beta.properties.push({ key: "Microsoft.VisualStudio.Code.PreRelease", value: "true" });
        const data = gallery(
            beta,
            release("1.0.0-beta.1"),
            release("0.10.0"),
            release("0.9.9", "universal"),
            release("0.11.0", "darwin-arm64"),
            release("1.0.0", "linux-x64", "^1.110.0"),
            release("invalid"),
            { version: "3.0.0" },
            null
        );
        assert.equal(latestRelease(data, "linux-x64", "1.100.0"), "0.10.0");
        assert.equal(latestRelease(data, "darwin-arm64", "1.100.0-insider"), "0.11.0");
        assert.equal(latestRelease(data, "win32-x64", "1.100.0"), "0.9.9");
        assert.equal(latestRelease(data, "linux-x64", "1.80.0"), "");
        data.results[0].extensions[0].publisher.publisherName = "another";
        assert.throws(() => latestRelease(data, "linux-x64", "1.100.0"), /Missing Marketplace/);
    });

    await scenario("Query only EmberProbe metadata, reject errors and limit the response size", async () => {
        const signal = new AbortController().signal;
        const data = gallery(release("0.10.0"));
        const response = await queryGallery(signal, async (url, options) => {
            assert.equal(url, "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery");
            assert.equal(options.signal, signal);
            assert.equal(options.redirect, "error");
            assert.deepEqual(JSON.parse(options.body).filters[0].criteria, [
                { filterType: 7, value: "BakeSheep.emberprobe" }
            ]);
            return Response.json(data);
        });
        assert.deepEqual(response, data);
        await assert.rejects(
            queryGallery(signal, async () => new Response("", { status: 503 })),
            /query failed/
        );
        await assert.rejects(
            queryGallery(signal, async () => new Response("bad json")),
            SyntaxError
        );
        await assert.rejects(
            queryGallery(signal, async () => new Response(Buffer.alloc(262145))),
            /too large/
        );
    });

    await scenario("Keep one localized card across redraws and open only this extension's details", async () => {
        const { service, calls, notices, messages, view, vscode, commands } = fixture();
        await Promise.all([service.refresh(), service.refresh()]);
        await service.refresh();
        assert.equal(calls.length, 1);
        assert.equal(messages.length, 1);
        const sidebar = render(getModernWebviewContent({}, "zh"));
        try {
            sidebar.send(messages[0]);
            notices.replay((message) => sidebar.send(message));
            const card = () => sidebar.document.querySelector("#noticeGlobal .notice");
            assert.equal(sidebar.document.querySelectorAll("#noticeGlobal .notice").length, 1);
            assert.match(card().textContent, /EmberProbe v0.10.0 已发布/);
            assert.equal(card().querySelector(".notice-close"), null);
            sidebar.send({ type: "setLang", lang: "en" });
            assert.equal(card().querySelector("button").textContent, "View update");
            card().querySelector("button").click();
            const host = { _notices: notices, commandHandlers: { [OPEN_UPDATE_COMMAND]: () => service.open() } };
            await createSidebarHandler(host, view, vscode)(sidebar.messages.at(-1));
            assert.deepEqual(commands, [["extension.open", "BakeSheep.emberprobe"]]);
            assert.ok(notices.has("global", "extension-update"));
            sidebar.assertHealthy();
        } finally {
            sidebar.close();
            service.stop();
        }
    });

    await scenario(
        "Auto-install does not suppress reminders and the cached release is compared after an upgrade",
        async () => {
            const first = fixture({ autoUpdate: true });
            await first.service.refresh();
            assert.equal(first.messages.length, 1);
            for (const version of ["0.10.0-beta.1", "0.10.0", "0.11.0"]) {
                const next = fixture({ storage: first.storage, version });
                await next.service.refresh();
                assert.equal(next.calls.length, 0);
                assert.equal(next.messages.length, version.includes("beta") ? 1 : 0);
            }
            first.settings.autoCheckUpdates = false;
            await first.service.refresh();
            assert.equal(first.messages.at(-1).type, "noticeClear");
            assert.equal(first.clock.tasks.size, 0);
            first.settings.autoCheckUpdates = true;
            await first.service.refresh();
            assert.equal(first.messages.at(-1).type, "notice");
            for (const options of [{ uriScheme: "clion" }, { mode: 2 }, { mode: 3 }, { version: "bad" }]) {
                const other = fixture(options);
                await other.service.refresh();
                assert.equal(other.calls.length, 0);
            }
        }
    );

    await scenario("An offline check stays quiet, retries, and removes a withdrawn release", async () => {
        const { service, clock, messages } = fixture();
        await service.refresh();
        service.query = async () => {
            throw Error("offline");
        };
        await clock.advance(6 * HOUR);
        assert.equal(messages.length, 1);
        service.query = async () => gallery(release("0.9.9"));
        await clock.advance(HOUR);
        assert.equal(messages.at(-1).type, "noticeClear");
        service.stop();
        assert.equal(clock.tasks.size, 0);
    });

    await scenario("Timeout retries while closing the sidebar cancels even a late successful query", async () => {
        const { service, clock, messages } = fixture();
        service.query = (signal) =>
            new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
        const pending = service.refresh();
        await clock.advance(8000);
        await pending;
        assert.equal(clock.tasks.size, 1);
        const late = Promise.withResolvers();
        service.query = () => late.promise;
        await clock.advance(HOUR);
        service.stop();
        late.resolve(gallery(release("1.0.0")));
        await clock.advance(0);
        assert.equal(clock.tasks.size, 0);
        assert.equal(messages.length, 0);
    });
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
