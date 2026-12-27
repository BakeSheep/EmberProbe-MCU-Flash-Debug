"use strict";

const assert = require("assert");
const { JSDOM } = require("jsdom");
const { scenario } = require("./helpers/scenario");
const { render } = require("./helpers/render-webview");
const { FakeClock } = require("./helpers/fake-clock");
const { findSourceLinks, createSourceLinkProvider } = require("../src/webview/rttPanel/links");
const { installStyleCspShim, toHexColor } = require("../src/webview/rttPanel/terminalEngine");
const { getRttPanelContent } = require("../src/rttPanelView");
const { RttPanelHost, CONTEXT_KEY, CONTAINER_COMMAND } = require("../src/services/rttPanelHost");
const { RTT_PANEL_ROUTES, createRttPanelHandler } = require("../src/controllers/rttPanelRoutes");
const { MAX_WRITE_BYTES } = require("../src/services/rttTerminalService");

function runningStatus(overrides = {}) {
    return {
        type: "rttPanelStatus",
        state: "running",
        inputMode: "line",
        history: {},
        channels: [{ index: 0, name: "Terminal", generation: 1, active: true, hasInput: true }],
        ...overrides
    };
}

function panelState(view) {
    return view.window.eval("state");
}

async function flushChannel(view, index) {
    const channel = panelState(view).channels.get(index);
    if (channel) await channel.terminal.flush();
}

function channelText(view, index) {
    return panelState(view).channels.get(index)?.terminal.getText() || "";
}

function sendXtermKey(view, channelIndex, init) {
    const textarea = panelState(view).channels.get(channelIndex).terminal.pane.querySelector(".xterm-helper-textarea");
    const event = new view.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    textarea.dispatchEvent(event);
    return event;
}

(async () => {
    await scenario("RTT uses the bundled monospace family for the terminal and its input", () => {
        const view = render(getRttPanelContent("en"), {}, { keepStyles: true });
        try {
            view.send(runningStatus());
            const options = panelState(view).channels.get(0).terminal.terminal.options;
            assert.match(options.fontFamily, /^"EmberProbe Source Code Pro",/);
            assert.strictEqual(options.fontSize, 13);
            assert.strictEqual(options.lineHeight, 1.4);
            const style = view.window.getComputedStyle(view.document.querySelector(".input-row"));
            assert.strictEqual(style.fontFamily, "var(--ep-mono)");
        } finally {
            view.close();
        }
    });
    await scenario("RTT search input and option buttons share a centred control row", () => {
        const view = render(getRttPanelContent("en"), {}, { keepStyles: true });
        try {
            const style = (selector) => view.window.getComputedStyle(view.document.querySelector(selector));
            const input = style("#searchInput");
            assert.strictEqual(input.boxSizing, "border-box");
            for (const button of ["#searchCase", "#searchRegex", "#searchNext", "#searchClose"]) {
                assert.strictEqual(style(button).height, input.height, button);
                assert.strictEqual(style(button).alignItems, "center", button);
                assert.strictEqual(style(button).justifyContent, "center", button);
            }
        } finally {
            view.close();
        }
    });

    await scenario(
        "source link matcher finds GCC, Windows and Keil file locations while skipping timestamps and URLs",
        () => {
            const line =
                "[12:34:56.789] E (src/main.c:142) fail at Core\\Src\\app.cpp:88:12 and main.c(42, 7) see https://example.com/a.c:12 and 00000000  74 72";
            const found = findSourceLinks(line).map(({ path, line: ln, column }) => ({ path, line: ln, column }));
            assert.deepStrictEqual(found, [
                { path: "src/main.c", line: 142, column: 1 },
                { path: "Core\\Src\\app.cpp", line: 88, column: 12 },
                { path: "main.c", line: 42, column: 7 }
            ]);

            const abs = findSourceLinks(
                "panic C:\\Users\\dev\\fw\\drivers/uart.c:9 /home/ci/zephyr/subsys/shell.c:105:4 mixed C:\\a/b\\c/d.h:3"
            );
            assert.deepStrictEqual(
                abs.map(({ path, line: ln, column }) => ({ path, line: ln, column })),
                [
                    { path: "C:\\Users\\dev\\fw\\drivers/uart.c", line: 9, column: 1 },
                    { path: "/home/ci/zephyr/subsys/shell.c", line: 105, column: 4 },
                    { path: "C:\\a/b\\c/d.h", line: 3, column: 1 }
                ]
            );
            assert.deepStrictEqual(findSourceLinks("src/main.c:0"), [], "line 0 is invalid");
            assert.deepStrictEqual(findSourceLinks("0x20000000:12 [00:01:02.345]"), []);

            // Pathological slash runs must stay linear without catastrophic regex backtracking.
            const t0 = performance.now();
            assert.deepStrictEqual(findSourceLinks("a/".repeat(200) + "x.c"), []);
            assert.deepStrictEqual(findSourceLinks("/".repeat(500)), []);
            assert.ok(performance.now() - t0 < 200, "source link matcher stays linear on long slash runs");

            // Wrapped line reader skips wide-char wrap padding and bounds scans over huge unbroken lines.
            const fakeCells = (spec) => ({
                length: spec.length,
                getCell(col, out) {
                    const entry = spec[col] || { chars: "", width: 1 };
                    out.getWidth = () => entry.width;
                    out.getChars = () => entry.chars;
                    return out;
                }
            });
            const row0 = Object.assign(
                fakeCells([
                    ..."ab ".split("").map((chars) => ({ chars, width: 1 })),
                    { chars: "", width: 1 } // padding before wide char wrapped to next row
                ]),
                { isWrapped: false }
            );
            const row1 = Object.assign(
                fakeCells([
                    { chars: "中", width: 2 },
                    { chars: "", width: 0 },
                    ..." main.c:9".split("").map((chars) => ({ chars, width: 1 }))
                ]),
                { isWrapped: true }
            );
            const provider = createSourceLinkProvider(
                {
                    buffer: {
                        active: {
                            length: 2,
                            getLine: (i) => (i === 0 ? row0 : row1),
                            getNullCell: () => ({ getWidth: () => 1, getChars: () => "" })
                        }
                    }
                },
                {}
            );
            let provided = null;
            provider.provideLinks(1, (links) => (provided = links));
            assert.strictEqual(provided.length, 1);
            assert.strictEqual(provided[0].text, "main.c:9");
            assert.deepStrictEqual(provided[0].range, { start: { x: 4, y: 2 }, end: { x: 11, y: 2 } });
        }
    );

    await scenario("color normalization and CSP style shim keep strict CSP intact", () => {
        assert.strictEqual(toHexColor("#f0a", "#000000"), "#ff00aa");
        assert.strictEqual(toHexColor("#112233", "#000000"), "#112233");
        assert.strictEqual(toHexColor("rgb(10, 20, 30)", "#000000"), "#0a141e");
        assert.strictEqual(toHexColor("rgba(255, 255, 255, 0.5)", "#000000", "#000000"), "#808080");
        assert.strictEqual(toHexColor("not-a-color", "#613214"), "#613214");

        const dom = new JSDOM('<!doctype html><html><head><script nonce="abc123"></script></head><body></body></html>');
        try {
            const doc = dom.window.document;
            installStyleCspShim(doc);
            const style = doc.createElement("style");
            assert.strictEqual(style.getAttribute("nonce"), "abc123");
            const span = doc.createElement("span");
            span.setAttribute("style", "color: rgb(255, 0, 0); background-color: #112233; --myVar: 12px;");
            assert.strictEqual(span.style.color, "rgb(255, 0, 0)");
            assert.strictEqual(span.style.backgroundColor, "rgb(17, 34, 51)");
            assert.strictEqual(span.style.getPropertyValue("--myVar").trim(), "12px");
            span.setAttribute("style", "");
            assert.strictEqual(span.style.color, "");
        } finally {
            dom.window.close();
        }
    });

    await scenario("the panel page renders xterm output, supports full VT sequences and sends lines", async () => {
        const view = render(getRttPanelContent("en"));
        try {
            const doc = view.document;
            assert.ok(view.messages.some((message) => message.type === "ready"));
            assert.ok(view.messages.some((message) => message.type === "getWebviewSettings"));
            const input = doc.getElementById("input");
            assert.strictEqual(input.disabled, true);
            assert.match(input.placeholder, /RTT is running/);
            assert.strictEqual(doc.getElementById("empty").hidden, false);

            view.send({
                ...runningStatus({ history: { 0: ["first", "second"] } }),
                type: "rttPanelSnapshot",
                channels: [
                    {
                        index: 0,
                        name: "Terminal",
                        active: true,
                        hasInput: true,
                        text: "boot\r\n\x1b[31mred\x1b[0m\r\nprogress 10%\rprogress 100%\r\n"
                    }
                ]
            });
            await flushChannel(view, 0);
            assert.strictEqual(doc.getElementById("tabs").hidden, true, "one channel needs no tabs");
            assert.strictEqual(doc.getElementById("empty").hidden, true);
            assert.ok(doc.querySelector("#terminalHost .xterm"), "xterm mounted inside terminalHost");
            assert.deepStrictEqual(channelText(view, 0).split("\n"), ["boot", "red", "progress 100%", ""]);

            // Full VT escape sequences (cursor positioning + screen clear) work natively in xterm.
            view.send({ type: "rttOutput", channel: 0, text: "more\r\n" });
            await flushChannel(view, 0);
            assert.strictEqual(channelText(view, 0).split("\n")[3], "more");
            view.send({ type: "rttOutput", channel: 0, text: "\x1b[2J\x1b[Hshell> ready\r\n" });
            await flushChannel(view, 0);
            assert.ok(channelText(view, 0).includes("shell> ready"));
            view.send({ type: "rttOutput", channel: 9, text: "ignored" });
            view.send({ type: "rttOutput", channel: 0, text: 5 });

            assert.strictEqual(input.disabled, false);
            input.value = "hello";
            doc.getElementById("inputRow").dispatchEvent(new view.window.Event("submit", { cancelable: true }));
            assert.deepStrictEqual(view.messages.at(-1), { type: "rttSend", id: 1, channel: 0, text: "hello" });
            assert.strictEqual(input.disabled, true, "one line at a time");
            view.send({ type: "rttSendResult", id: 7, ok: true });
            assert.strictEqual(input.value, "hello", "a stale result is ignored");
            view.send({ type: "rttSendResult", id: 1, ok: false, message: "write failed" });
            assert.strictEqual(input.value, "hello", "a refused line stays in the box");
            assert.strictEqual(doc.getElementById("inputError").textContent, "write failed");
            input.dispatchEvent(new view.window.Event("input"));
            assert.strictEqual(doc.getElementById("inputError").hidden, true, "editing clears the error");
            const key = (name, extra = {}) =>
                input.dispatchEvent(new view.window.KeyboardEvent("keydown", { key: name, bubbles: true, ...extra }));
            key("ArrowUp");
            assert.strictEqual(input.value, "second");
            key("ArrowUp");
            key("ArrowUp");
            assert.strictEqual(input.value, "first");
            key("ArrowDown");
            key("ArrowDown");
            assert.strictEqual(input.value, "hello", "Down past the newest line restores the draft");
            key("ArrowDown");
            key("ArrowUp", { isComposing: true });
            assert.strictEqual(input.value, "hello", "arrows during IME composition belong to the IME");
            doc.getElementById("inputRow").dispatchEvent(new view.window.Event("submit", { cancelable: true }));
            view.send({ type: "rttSendResult", id: 2, ok: true });
            assert.strictEqual(input.value, "");
            view.send(runningStatus({ state: "stopped", channels: [{ index: 0, name: "Terminal", active: false }] }));
            assert.strictEqual(input.disabled, true);
            assert.match(input.placeholder, /RTT is running/);
            view.assertHealthy();
        } finally {
            view.close();
        }
    });

    await scenario(
        "several channels get lazy mounting, tabs, unread marks, clearing and selection persistence",
        async () => {
            const view = render(getRttPanelContent("zh"));
            try {
                const doc = view.document;
                const channels = [
                    { index: 0, name: "Terminal", active: true, hasInput: true },
                    { index: 2, name: "", active: true, hasInput: false }
                ];
                view.send(runningStatus({ channels }));
                const tabs = () => [...doc.querySelectorAll("#tabs .tab")];
                assert.strictEqual(doc.getElementById("tabs").hidden, false);
                assert.deepStrictEqual(
                    tabs().map((tab) => tab.textContent),
                    ["#0 Terminal", "#2"]
                );
                assert.strictEqual(panelState(view).channels.get(0).terminal.mounted, true);
                assert.strictEqual(
                    panelState(view).channels.get(2).terminal.mounted,
                    false,
                    "unselected channel mounts lazily"
                );

                view.send({ type: "rttOutput", channel: 2, text: "log line\r\n" });
                assert.ok(tabs()[1].classList.contains("unread"));
                tabs()[1].click();
                await flushChannel(view, 2);
                assert.strictEqual(panelState(view).selected, 2);
                assert.strictEqual(panelState(view).channels.get(2).terminal.mounted, true);
                assert.strictEqual(view.getState().selected, 2, "the selection survives a page reload");
                assert.strictEqual(channelText(view, 2), "log line\n");
                assert.ok(!tabs()[1].classList.contains("unread"));
                assert.strictEqual(doc.getElementById("input").disabled, true, "no down buffer, no input");
                assert.match(doc.getElementById("input").placeholder, /down/);

                view.send({ type: "rttOutput", channel: 0, text: "a\r\n" });
                view.send({ type: "rttOutput", channel: 0, text: "b\r\n" });
                assert.ok(tabs()[0].classList.contains("unread"));
                view.send(runningStatus({ channels: [{ ...channels[0], active: false }] }));
                await flushChannel(view, 0);
                assert.strictEqual(panelState(view).selected, 0, "a vanished channel hands the view over");
                assert.strictEqual(doc.getElementById("tabs").hidden, true);
                assert.strictEqual(channelText(view, 0), "a\nb\n");

                view.send({ type: "rttClearRequest" });
                await flushChannel(view, 0);
                assert.deepStrictEqual(view.messages.at(-1), { type: "rttClear", channel: 0 });
                assert.strictEqual(channelText(view, 0), "");

                view.send(runningStatus({ channels: [] }));
                assert.strictEqual(doc.getElementById("empty").hidden, false);
                const count = view.messages.length;
                view.send({ type: "rttClearRequest" });
                assert.strictEqual(view.messages.length, count, "nothing to clear without a channel");
                view.assertHealthy();
            } finally {
                view.close();
            }
        }
    );

    await scenario(
        "Ctrl+F and rttFindRequest drive SearchAddon with toggles, match count and Escape close",
        async () => {
            const clock = new FakeClock();
            const view = render(getRttPanelContent("en"), {}, { clock });
            try {
                const doc = view.document;
                view.send({
                    ...runningStatus(),
                    type: "rttPanelSnapshot",
                    channels: [
                        {
                            index: 0,
                            name: "Terminal",
                            active: true,
                            hasInput: true,
                            text: "alpha error 1\r\nAlpha ERROR 2\r\nalpha_word\r\n"
                        }
                    ]
                });
                await clock.advance(0);
                const bar = doc.getElementById("searchBar");
                const input = doc.getElementById("searchInput");
                const count = doc.getElementById("searchCount");
                assert.strictEqual(bar.hidden, true);
                for (const id of ["searchCase", "searchWord", "searchRegex"]) {
                    assert.ok(doc.getElementById(id).getAttribute("aria-label"), `${id} has aria-label`);
                }

                // Ctrl+F inside xterm with a selection opens once and lands on the first match (1/3, not 2/3).
                panelState(view).channels.get(0).terminal.terminal.select(0, 0, 5);
                sendXtermKey(view, 0, { key: "f", keyCode: 70, ctrlKey: true });
                assert.strictEqual(bar.hidden, false);
                assert.strictEqual(input.value, "alpha");
                assert.strictEqual(count.textContent, "1/3");

                // Pressing Ctrl+F again while open on the same query keeps the current match index.
                doc.getElementById("searchNext").click();
                assert.strictEqual(count.textContent, "2/3");
                view.window.dispatchEvent(
                    new view.window.KeyboardEvent("keydown", {
                        key: "f",
                        ctrlKey: true,
                        bubbles: true,
                        cancelable: true
                    })
                );
                assert.strictEqual(count.textContent, "2/3");

                // Unrelated root style mutations do not reset the active search match index.
                doc.documentElement.style.setProperty("--unrelated-probe", "1");
                assert.strictEqual(count.textContent, "2/3");

                // Escape closes the search bar even when focus is on a navigation button.
                doc.getElementById("searchNext").dispatchEvent(
                    new view.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
                );
                assert.strictEqual(bar.hidden, true);
                assert.strictEqual(panelState(view).channels.get(0).terminal.hasSelection(), false);

                view.send({ type: "rttFindRequest" });
                assert.strictEqual(bar.hidden, false);
                input.value = "error";
                input.dispatchEvent(new view.window.Event("input"));
                assert.strictEqual(count.textContent, "1/2");

                // Case-sensitive narrows to lowercase "error".
                doc.getElementById("searchCase").click();
                assert.strictEqual(doc.getElementById("searchCase").getAttribute("aria-pressed"), "true");
                assert.strictEqual(count.textContent, "1/1");
                doc.getElementById("searchCase").click();

                // Whole-word skips "alpha_word" and matches two "alpha" tokens.
                input.value = "alpha";
                input.dispatchEvent(new view.window.Event("input"));
                assert.match(count.textContent, /^[1-3]\/3$/);
                doc.getElementById("searchWord").click();
                assert.match(count.textContent, /^[1-2]\/2$/);
                doc.getElementById("searchWord").click();

                // Regex toggle handles both valid patterns and invalid in-progress patterns without throwing.
                doc.getElementById("searchRegex").click();
                input.value = "error [0-9]+";
                input.dispatchEvent(new view.window.Event("input"));
                assert.match(count.textContent, /^[1-2]\/2$/);
                const firstMatch = count.textContent;
                doc.getElementById("searchNext").click();
                assert.notStrictEqual(count.textContent, firstMatch);
                doc.getElementById("searchPrev").click();
                assert.strictEqual(count.textContent, firstMatch);
                input.value = "[invalid";
                input.dispatchEvent(new view.window.Event("input"));
                assert.strictEqual(count.textContent, "No results");

                // Clearing the channel while search is open resets the match count and SearchAddon cache.
                doc.getElementById("searchRegex").click();
                panelState(view).channels.get(0).terminal.terminal.clearSelection();
                input.value = "error";
                input.dispatchEvent(new view.window.Event("input"));
                assert.strictEqual(count.textContent, "1/2");
                view.send({ type: "rttClearRequest" });
                await clock.advance(0);
                await clock.advance(250);
                assert.strictEqual(count.textContent, "No results");

                input.dispatchEvent(
                    new view.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
                );
                assert.strictEqual(bar.hidden, true);

                // Ctrl+F shortcut reopens the search bar.
                view.window.dispatchEvent(
                    new view.window.KeyboardEvent("keydown", {
                        key: "f",
                        ctrlKey: true,
                        bubbles: true,
                        cancelable: true
                    })
                );
                assert.strictEqual(bar.hidden, false);
                doc.getElementById("searchClose").click();
                assert.strictEqual(bar.hidden, true);
                view.assertHealthy();
            } finally {
                view.close();
            }
        }
    );

    await scenario("clearing is ordered after queued snapshot and live writes, before new output", async () => {
        const view = render(getRttPanelContent("en"));
        try {
            const output = (text) => view.send({ type: "rttOutput", channel: 0, text });
            view.send(
                runningStatus({
                    type: "rttPanelSnapshot",
                    channels: [{ index: 0, active: true, text: "old snapshot" }]
                })
            );
            view.send({ type: "rttClearRequest" });
            await flushChannel(view, 0);
            assert.strictEqual(channelText(view, 0), "");
            output("before\r\n\x1b]0;unfinished");
            view.send({ type: "rttClearRequest" });
            output("after\r\n");
            await flushChannel(view, 0);
            assert.strictEqual(channelText(view, 0), "after\n");
            view.assertHealthy();
        } finally {
            view.close();
        }
    });

    await scenario("search releases its selection on Escape but preserves a later manual selection", async () => {
        const view = render(getRttPanelContent("en"));
        try {
            view.send(runningStatus({ inputMode: "raw" }));
            view.send({ type: "rttOutput", channel: 0, generation: 1, text: "match other" });
            await flushChannel(view, 0);
            const terminal = panelState(view).channels.get(0).terminal.terminal;
            const input = view.document.getElementById("searchInput");
            const escape = () =>
                input.dispatchEvent(new view.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            const interrupt = () => sendXtermKey(view, 0, { key: "c", keyCode: 67, ctrlKey: true });
            view.send({ type: "rttFindRequest" });
            input.value = "match";
            input.dispatchEvent(new view.window.Event("input"));
            assert.strictEqual(terminal.getSelection(), "match");
            escape();
            interrupt();
            assert.strictEqual(view.messages.at(-1).data, "\x03");
            view.send({ type: "rttFindRequest" });
            terminal.select(6, 0, 5);
            escape();
            interrupt();
            assert.deepStrictEqual(view.messages.at(-1), { type: "copyText", text: "other" });
        } finally {
            view.close();
        }
    });

    await scenario("search distinguishes exactly 1000 matches from a truncated result count", async () => {
        const view = render(getRttPanelContent("en"));
        try {
            view.send(runningStatus());
            view.send({
                type: "rttOutput",
                channel: 0,
                generation: 1,
                text: "hit exact\r\n".repeat(1000) + "hit\r\n".repeat(200)
            });
            await flushChannel(view, 0);
            view.send({ type: "rttFindRequest" });
            const input = view.document.getElementById("searchInput");
            for (const [query, count] of [
                ["exact", "1000"],
                ["hit", "1000+"]
            ]) {
                input.value = query;
                input.dispatchEvent(new view.window.Event("input"));
                assert.strictEqual(view.document.getElementById("searchCount").textContent.split("/")[1], count);
            }
        } finally {
            view.close();
        }
    });

    await scenario("keys and paste still work while replayed terminal responses are suppressed", async () => {
        const view = render(getRttPanelContent("en"));
        try {
            view.send(
                runningStatus({
                    type: "rttPanelSnapshot",
                    inputMode: "raw",
                    channels: [
                        {
                            index: 0,
                            generation: 1,
                            active: true,
                            hasInput: true,
                            text: "shell\x1b[6n\x1b[?1004h\x1b]10;?\x07"
                        }
                    ]
                })
            );
            sendXtermKey(view, 0, { key: "a", keyCode: 65 });
            const terminal = panelState(view).channels.get(0).terminal;
            const paste = new view.window.Event("paste", { bubbles: true });
            Object.defineProperty(paste, "clipboardData", { value: { getData: () => "bc" } });
            terminal.pane.querySelector(".xterm-helper-textarea").dispatchEvent(paste);
            await flushChannel(view, 0);
            terminal.focus();
            assert.deepStrictEqual(
                view.messages.filter((m) => m.type === "rttSendRaw").map((m) => m.data),
                ["a", "bc"]
            );
            view.assertHealthy();
        } finally {
            view.close();
        }
    });

    await scenario("raw responses from a queued query cannot cross an attachment boundary", async () => {
        const view = render(getRttPanelContent("en"));
        try {
            const status = (generation) =>
                runningStatus({ inputMode: "raw", channels: [{ index: 0, active: true, hasInput: true, generation }] });
            const output = (generation, text) => view.send({ type: "rttOutput", channel: 0, generation, text });
            const sent = () => view.messages.filter((m) => m.type === "rttSendRaw");
            view.send(status(1));
            output(1, "kept\r\n\x1b[6n\x1b[6");
            view.send(status(2));
            view.send({ type: "rttInputProblem", channel: 0, generation: 1, message: "stale" });
            assert.strictEqual(view.document.getElementById("inputError").hidden, true);
            output(1, "late\x1b[6n");
            output(2, "n");
            await flushChannel(view, 0);
            assert.deepStrictEqual(sent(), []);
            assert.strictEqual(channelText(view, 0), "kept\nn");
            output(2, "\x1b[6n");
            await flushChannel(view, 0);
            assert.deepStrictEqual(sent(), [{ type: "rttSendRaw", channel: 0, generation: 2, data: "\x1b[2;2R" }]);
            sendXtermKey(view, 0, { key: "x", keyCode: 88 });
            assert.deepStrictEqual(sent().at(-1), { type: "rttSendRaw", channel: 0, generation: 2, data: "x" });
        } finally {
            view.close();
        }
    });

    await scenario("raw mode routes VT keystrokes via xterm onData and preserves selection copy", async () => {
        const view = render(getRttPanelContent("en"));
        try {
            const doc = view.document;
            view.send(runningStatus({ inputMode: "raw" }));
            await flushChannel(view, 0);
            assert.strictEqual(doc.getElementById("inputRow").hidden, true);
            assert.strictEqual(doc.getElementById("rawHint").hidden, false);
            assert.strictEqual(doc.getElementById("output").tabIndex, 0);

            const sent = () =>
                view.messages.filter((message) => message.type === "rttSendRaw").map((message) => message.data);

            sendXtermKey(view, 0, { key: "a", keyCode: 65 });
            sendXtermKey(view, 0, { key: "Enter", keyCode: 13 });
            sendXtermKey(view, 0, { key: "Backspace", keyCode: 8 });
            sendXtermKey(view, 0, { key: "ArrowUp", keyCode: 38 });
            sendXtermKey(view, 0, { key: "c", keyCode: 67, ctrlKey: true });
            assert.deepStrictEqual(sent(), ["a", "\r", "\x7f", "\x1b[A", "\x03"]);

            // Selecting text makes Ctrl+C copy via host fallback instead of sending \x03.
            view.send({ type: "rttOutput", channel: 0, generation: 1, text: "copy-me\r\n" });
            await flushChannel(view, 0);
            panelState(view).channels.get(0).terminal.terminal.select(0, 0, 7);
            sendXtermKey(view, 0, { key: "c", keyCode: 67, ctrlKey: true });
            assert.strictEqual(sent().length, 5, "Ctrl+C with selection does not transmit ETX");
            assert.deepStrictEqual(
                view.messages.findLast((message) => message.type === "copyText"),
                { type: "copyText", text: "copy-me" }
            );
            panelState(view).channels.get(0).terminal.terminal.clearSelection();

            view.send({ type: "rttInputProblem", channel: 0, generation: 1, message: "too long" });
            assert.strictEqual(doc.getElementById("inputError").textContent, "too long");
            view.send({ type: "rttInputProblem", channel: 3, message: "other" });
            assert.strictEqual(doc.getElementById("inputError").textContent, "too long");

            view.send(runningStatus({ inputMode: "line" }));
            sendXtermKey(view, 0, { key: "z", keyCode: 90 });
            assert.strictEqual(sent().length, 5, "line mode leaves keys in the output area alone");

            view.send(runningStatus({ state: "pending-host", inputMode: "raw" }));
            sendXtermKey(view, 0, { key: "z", keyCode: 90 });
            assert.strictEqual(sent().length, 5, "no raw input while RTT is paused");

            // Replaying snapshot or lazy background channel output with VT queries (DSR/DA1) must not write to firmware.
            const beforeReplay = sent().length;
            view.send({
                type: "rttPanelSnapshot",
                state: "running",
                inputMode: "raw",
                history: {},
                channels: [
                    {
                        index: 0,
                        name: "Shell",
                        generation: 1,
                        active: true,
                        hasInput: true,
                        text: "boot\r\n\x1b[6n\x1b[c\x1b[?1004h\r\n"
                    },
                    {
                        index: 1,
                        name: "Aux",
                        generation: 1,
                        active: true,
                        hasInput: true,
                        text: "aux\r\n\x1b[6n\x1b[?1004h\r\n"
                    }
                ]
            });
            await flushChannel(view, 0);
            panelState(view).channels.get(0).terminal.focus();
            assert.strictEqual(sent().length, beforeReplay, "snapshot replay must suppress terminal query responses");
            doc.querySelector('#tabs [data-channel="1"]').click();
            await flushChannel(view, 1);
            assert.strictEqual(sent().length, beforeReplay, "lazy mount replay must suppress terminal query responses");
            sendXtermKey(view, 1, { key: "x", keyCode: 88 });
            assert.strictEqual(sent().length, beforeReplay + 1, "interactive raw keystrokes resume after replay");
            view.assertHealthy();
        } finally {
            view.close();
        }
    });

    await scenario(
        "WebGL context loss falls back cleanly to DOM renderer and releases GPU contexts across tabs",
        async () => {
            let created = 0;
            let disposed = 0;
            let triggerLoss = null;
            const view = render(
                getRttPanelContent("en"),
                {},
                {
                    beforeParse(window) {
                        Object.defineProperty(window, "EmberProbeXterm", {
                            configurable: true,
                            set(bundle) {
                                const wrapped = {
                                    ...bundle,
                                    WebglAddon: class FakeWebglAddon {
                                        constructor() {
                                            created++;
                                            this._loss = [];
                                        }
                                        onContextLoss(cb) {
                                            this._loss.push(cb);
                                            triggerLoss = () => {
                                                for (const listener of this._loss) listener();
                                            };
                                            return { dispose() {} };
                                        }
                                        activate() {}
                                        dispose() {
                                            disposed++;
                                        }
                                    }
                                };
                                Object.defineProperty(window, "EmberProbeXterm", {
                                    value: wrapped,
                                    writable: true,
                                    configurable: true
                                });
                            },
                            get() {
                                return undefined;
                            }
                        });
                    }
                }
            );
            try {
                view.send(
                    runningStatus({
                        channels: [
                            { index: 0, name: "Terminal", active: true, hasInput: true },
                            { index: 1, name: "Trace", active: true, hasInput: false }
                        ]
                    })
                );
                assert.strictEqual(created, 1, "only active channel attaches WebGL");
                assert.strictEqual(panelState(view).channels.get(0).terminal.webglActive, true);
                assert.strictEqual(panelState(view).channels.get(1).terminal.webglActive, false);

                view.document.querySelector('#tabs [data-channel="1"]').click();
                assert.strictEqual(disposed, 1, "leaving channel 0 releases its WebGL context");
                assert.strictEqual(created, 2, "channel 1 attaches a single WebGL context");
                assert.strictEqual(panelState(view).channels.get(0).terminal.webglActive, false);
                assert.strictEqual(panelState(view).channels.get(1).terminal.webglActive, true);

                triggerLoss();
                assert.strictEqual(panelState(view).webglDisabled, true);
                assert.strictEqual(panelState(view).channels.get(1).terminal.webglActive, false);
                view.document.querySelector('#tabs [data-channel="0"]').click();
                assert.strictEqual(created, 2, "WebGL stays disabled after context loss");
                view.assertHealthy();
            } finally {
                view.close();
            }

            // Failed WebglAddon activation disposes both the addon and its context-loss listener.
            let failAddonDisposed = 0;
            let failLossDisposed = 0;
            const failView = render(
                getRttPanelContent("en"),
                {},
                {
                    beforeParse(window) {
                        Object.defineProperty(window, "EmberProbeXterm", {
                            configurable: true,
                            set(bundle) {
                                const wrapped = {
                                    ...bundle,
                                    WebglAddon: class FailingWebglAddon {
                                        onContextLoss() {
                                            return {
                                                dispose() {
                                                    failLossDisposed++;
                                                }
                                            };
                                        }
                                        activate() {
                                            throw new Error("WebGL2 unavailable");
                                        }
                                        dispose() {
                                            failAddonDisposed++;
                                        }
                                    }
                                };
                                Object.defineProperty(window, "EmberProbeXterm", {
                                    value: wrapped,
                                    writable: true,
                                    configurable: true
                                });
                            },
                            get() {
                                return undefined;
                            }
                        });
                    }
                }
            );
            try {
                failView.send(runningStatus());
                assert.strictEqual(panelState(failView).webglDisabled, true);
                assert.strictEqual(failLossDisposed, 1, "context-loss listener is disposed on init failure");
                assert.strictEqual(failAddonDisposed, 1, "addon is disposed on init failure");
                failView.assertHealthy();
            } finally {
                failView.close();
            }
        }
    );

    await scenario("source and external links require Ctrl+Click and post validated messages", async () => {
        const providers = [];
        const view = render(
            getRttPanelContent("en"),
            {},
            {
                beforeParse(window) {
                    Object.defineProperty(window, "EmberProbeXterm", {
                        configurable: true,
                        set(bundle) {
                            const originalRegister = bundle.Terminal.prototype.registerLinkProvider;
                            bundle.Terminal.prototype.registerLinkProvider = function (provider) {
                                providers.push(provider);
                                return originalRegister.call(this, provider);
                            };
                            Object.defineProperty(window, "EmberProbeXterm", {
                                value: bundle,
                                writable: true,
                                configurable: true
                            });
                        },
                        get() {
                            return undefined;
                        }
                    });
                }
            }
        );
        try {
            view.send({
                ...runningStatus(),
                type: "rttPanelSnapshot",
                channels: [
                    {
                        index: 0,
                        name: "Terminal",
                        active: true,
                        hasInput: true,
                        text: "assert at src/main.c:142:5 see https://example.com/rtt\r\n"
                    }
                ]
            });
            await flushChannel(view, 0);
            assert.ok(providers.length >= 2, "both WebLinksAddon and source link provider registered");
            const provided = await new Promise((resolve) => {
                const collected = [];
                let pending = providers.length;
                for (const provider of providers) {
                    provider.provideLinks(1, (links) => {
                        if (Array.isArray(links)) collected.push(...links);
                        if (--pending === 0) resolve(collected);
                    });
                }
            });
            const sourceLink = provided.find((link) => link.text === "src/main.c:142:5");
            const webLink = provided.find((link) => link.text === "https://example.com/rtt");
            assert.ok(sourceLink, "source link provider matched src/main.c:142:5");
            assert.ok(webLink, "WebLinksAddon matched https://example.com/rtt");

            sourceLink.activate({ ctrlKey: false, metaKey: false, preventDefault() {} }, sourceLink.text);
            assert.strictEqual(
                view.messages.some((message) => message.type === "rttOpenSourceLink"),
                false,
                "plain click does not jump away from input focus"
            );
            sourceLink.activate({ ctrlKey: true, metaKey: false, preventDefault() {} }, sourceLink.text);
            assert.deepStrictEqual(view.messages.at(-1), {
                type: "rttOpenSourceLink",
                path: "src/main.c",
                line: 142,
                column: 5
            });
            webLink.activate({ ctrlKey: true, metaKey: false, preventDefault() {} }, webLink.text);
            assert.deepStrictEqual(view.messages.at(-1), {
                type: "rttOpenExternal",
                url: "https://example.com/rtt"
            });
            view.assertHealthy();
        } finally {
            view.close();
        }
    });

    await scenario("the host shows the tab once, reveals it, opens find and posts only to a ready page", async () => {
        const commands = [];
        const vscode = {
            commands: { executeCommand: async (...args) => commands.push(args) }
        };
        const renders = [];
        const host = {
            language: "en",
            _context: { extensionUri: "ext" },
            _webviewAssetRootUri: "assets",
            _renderWebview: (webview, html, scope) => renders.push({ webview, html, scope }),
            _rttTerminals: { panelSnapshot: () => ({ type: "rttPanelSnapshot", channels: [] }) }
        };
        const panel = new RttPanelHost(host, { vscode });
        await panel.ensureVisible();
        await panel.ensureVisible();
        assert.deepStrictEqual(commands, [["setContext", CONTEXT_KEY, true]]);
        await panel.reveal(true);
        assert.deepStrictEqual(commands.at(-1), [CONTAINER_COMMAND], "an unresolved view opens through its container");
        panel.post({ type: "rttOutput" }); // No view yet: dropped.
        await panel.find();
        assert.strictEqual(
            commands.filter((args) => args[0] === CONTAINER_COMMAND).length,
            2,
            "find() reveals an unresolved view"
        );
        panel.clear();
        panel.languageChanged();

        const posted = [];
        let listener = null;
        let disposeView = null;
        const shows = [];
        const view = {
            webview: {
                postMessage: async (message) => posted.push(message),
                onDidReceiveMessage: (handler) => {
                    listener = handler;
                    return { dispose: () => (listener = null) };
                }
            },
            show: (preserveFocus) => shows.push(preserveFocus),
            onDidDispose: (handler) => (disposeView = handler)
        };
        panel.resolveWebviewView(view);
        assert.deepStrictEqual(view.webview.options, { enableScripts: true, localResourceRoots: ["ext", "assets"] });
        assert.strictEqual(renders.at(-1).scope, "rttPanel");
        assert.match(renders.at(-1).html, /RTT Terminal/);
        panel.post({ type: "rttOutput", channel: 0, text: "early" });
        assert.deepStrictEqual(posted, [], "the page is not ready yet");
        await listener({ type: "ready" });
        await listener({ type: "unknown" });
        await listener(null);
        assert.deepStrictEqual(posted, [{ type: "rttPanelSnapshot", channels: [] }, { type: "rttFindRequest" }]);
        panel.post({ type: "rttOutput", channel: 0, text: "late" });
        await panel.find();
        assert.deepStrictEqual(shows, [false], "find() focuses a resolved view");
        panel.clear();
        assert.deepStrictEqual(posted.slice(2), [
            { type: "rttOutput", channel: 0, text: "late" },
            { type: "rttFindRequest" },
            { type: "rttClearRequest" }
        ]);
        await panel.reveal(false);
        assert.deepStrictEqual(shows, [false, false]);
        host.language = "zh";
        panel.languageChanged();
        assert.match(renders.at(-1).html, /RTT 终端/);
        panel.post({ type: "rttOutput" });
        assert.strictEqual(posted.length, 5, "a page rebuilt in another language waits for its ready again");
        disposeView();
        assert.strictEqual(listener, null);
        panel.post({ type: "rttOutput" });
        assert.strictEqual(posted.length, 5);
    });

    await scenario("panel routes validate raw keys, clear, clipboard, settings and links", async () => {
        const raw = [];
        const cleared = [];
        const copied = [];
        const openedExternal = [];
        const replies = [];
        const host = {
            _t: (key) => key,
            _copyToClipboard: (text) => copied.push(text),
            _rttTerminals: {
                sendRaw: (channel, data, generation) => {
                    raw.push([channel, data, generation]);
                    return data === "bad" ? { ok: false, message: "refused" } : { ok: true };
                },
                clearChannel: (channel) => cleared.push(channel)
            }
        };
        const vscode = {
            Uri: { parse: (url) => ({ toString: () => url }) },
            env: { openExternal: async (uri) => openedExternal.push(uri.toString()) },
            workspace: {
                workspaceFolders: [],
                getConfiguration: () => ({ get: () => true })
            }
        };
        const handle = createRttPanelHandler(
            host,
            { _view: { webview: { postMessage: (m) => replies.push(m) } } },
            vscode
        );
        await handle({ type: "rttSendRaw", channel: 0, generation: 1, data: "a" });
        await handle({ type: "rttSendRaw", channel: 0, generation: 1, data: "bad" });
        for (const invalid of [
            { channel: 0, generation: undefined, data: "a" },
            { channel: 0, generation: -1, data: "a" },
            { channel: 0, generation: "1", data: "a" },
            { channel: -1, data: "a" },
            { channel: 0, data: "" },
            { channel: 0, data: 3 },
            { channel: 0, data: "x".repeat(MAX_WRITE_BYTES + 1) }
        ])
            await handle({ type: "rttSendRaw", generation: 1, ...invalid });
        assert.deepStrictEqual(raw, [
            [0, "a", 1],
            [0, "bad", 1]
        ]);
        assert.deepStrictEqual(replies[0], { type: "rttInputProblem", channel: 0, generation: 1, message: "refused" });
        assert.strictEqual(replies.length, 8);
        assert.ok(replies.slice(1).every((reply) => reply.message === "rtt.input.invalid"));

        await handle({ type: "rttClear", channel: 2 });
        await handle({ type: "rttClear", channel: "2" });
        assert.deepStrictEqual(cleared, [2]);

        await handle({ type: "copyText", text: "selected" });
        await handle({ type: "copyText", text: 123 });
        assert.deepStrictEqual(copied, ["selected"]);

        await handle({ type: "getWebviewSettings" });
        assert.deepStrictEqual(replies.at(-1), { type: "webviewSettings", mouseWheelZoom: true });

        await handle({ type: "rttOpenExternal", url: "https://example.com" });
        await handle({ type: "rttOpenExternal", url: "javascript:alert(1)" });
        assert.deepStrictEqual(openedExternal, ["https://example.com/"]);

        await handle({ type: "rttOpenSourceLink", path: "src/main.c", line: 10 });

        assert.deepStrictEqual(Object.keys(RTT_PANEL_ROUTES).sort(), [
            "copyText",
            "getWebviewSettings",
            "ready",
            "rttClear",
            "rttOpenExternal",
            "rttOpenSourceLink",
            "rttSend",
            "rttSendRaw"
        ]);
        // A view that is gone must not break a reply.
        await createRttPanelHandler(host, {}, vscode)({ type: "rttSendRaw", channel: 0, generation: 1, data: "bad" });
    });

    console.log("RTT panel tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
