"use strict";

const assert = require("assert");
const { assertColumn, assertFields, rejectsCode, throwsCode } = require("./helpers/assertions");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { RttTerminalService, MAX_INPUT_BYTES } = require("../src/services/rttTerminalService");
const { RttAgentService } = require("../src/services/rttAgentService");
const { RttBuffer } = require("../src/rttBuffer");
const { formatTimestamp } = require("../src/rttLineFormatter");
const { FakeClock } = require("./helpers/fake-clock");
const { createRttTerminals, createRttController } = require("../src/composition");

const oneChannel = {
    up: [{ index: 0, name: "Terminal", size: 1024, flags: 2, mode: "block" }],
    down: [{ index: 0, name: "Input", size: 2048, flags: 0, mode: "skip" }]
};
const twoChannels = {
    up: [
        { index: 0, name: "Terminal", size: 1024, flags: 2, mode: "block" },
        { index: 2, name: "Log", size: 512, flags: 0, mode: "skip" }
    ],
    down: [{ index: 0, name: "Input", size: 16, flags: 0, mode: "skip" }]
};

function fakeVscode() {
    return { window: {} };
}

// The bottom panel's view: what the service posts to it and how often it asked to show it.
function fakePanel() {
    return {
        messages: [],
        visible: 0,
        reveals: [],
        post(message) {
            this.messages.push(message);
        },
        ensureVisible() {
            this.visible++;
        },
        reveal(preserveFocus) {
            this.reveals.push(preserveFocus);
        }
    };
}

// A controller stand-in with real RttBuffers: emit() feeds a channel, start/stop/reattach move the state and
// notify() reaches the service the way the provider forwards the controller's onStatus.
function fakeController(channels) {
    const writes = [];
    let generation = 0;
    let state = "stopped";
    let buffers = new Map();
    let yieldedFor = null;
    let extras = {};
    const controller = {
        writes,
        notify: null,
        status() {
            return {
                state,
                yieldedFor,
                ...extras,
                channels,
                buffers: [...buffers.entries()].map(([channel, buffer]) => ({
                    channel,
                    connected: true,
                    ...buffer.stats()
                }))
            };
        },
        async start({ origin } = {}) {
            controller.lastOrigin = origin;
            generation += 1;
            state = "running";
            extras = {};
            buffers = new Map(channels.up.map((channel) => [channel.index, new RttBuffer({ generation })]));
            controller.notify?.(controller.status());
            return controller.status();
        },
        async stop() {
            state = "stopped";
            extras = { reason: "user-stopped" };
            buffers = new Map();
            controller.notify?.(controller.status());
            return controller.status();
        },
        setState(next, { yieldedFor: operation, ...rest } = {}) {
            state = next;
            yieldedFor = operation || null;
            extras = rest;
            if (next === "stopped") buffers = new Map();
            controller.notify?.(controller.status());
        },
        reattach() {
            generation += 1;
            buffers = new Map(channels.up.map((channel) => [channel.index, new RttBuffer({ generation })]));
            controller.notify?.(controller.status());
        },
        emit(channel, data) {
            buffers.get(channel)?.append(data);
        },
        read(channel, request) {
            if (state !== "running") throw Object.assign(new Error("RTT is stopped"), { code: "RTT_NOT_RUNNING" });
            return buffers.get(channel).read(request);
        },
        write(channel, data) {
            if (state !== "running") throw Object.assign(new Error("RTT is stopped"), { code: "RTT_NOT_RUNNING" });
            writes.push({ channel, data: String(data) });
            return Buffer.byteLength(String(data));
        }
    };
    return controller;
}

function privateRttConfig(vscode) {
    const { bindFrontendSettings, frontendConfiguration } = require("../src/services/frontendSettings");
    const state = new Map();
    bindFrontendSettings(vscode, { get: (key) => state.get(key), update: async (key, value) => state.set(key, value) });
    return frontendConfiguration(vscode);
}
function makeService({ channels = oneChannel, settings = {}, vscode } = {}) {
    const controller = fakeController(channels);
    const notices = [];
    const noticeIds = [];
    const cleared = [];
    const posted = [];
    const clock = new FakeClock();
    const panel = fakePanel();
    const service = new RttTerminalService({
        vscode: vscode || fakeVscode(),
        clock,
        controller: () => controller,
        t: (key, params) => key + (params?.bytes !== undefined ? ` ${params.bytes}` : ""),
        settings: () => ({ timestamps: false, logFile: "", logMaxBytes: 8 * 1024 * 1024, ...settings }),
        onNotice: (notice, id) => {
            notices.push(notice);
            noticeIds.push(id);
        },
        clearNotice: (id) => cleared.push(id),
        post: (message) => posted.push(message),
        panel: () => panel
    });
    controller.notify = (status) => service.onStatus(status);
    return { service, controller, clock, notices, noticeIds, cleared, posted, panel, vscode: service._vscode };
}

// The text the panel received for one channel, collected from the moment this is called.
const outputOf = (panel, channel) => {
    const from = panel.messages.length;
    return () =>
        panel.messages
            .slice(from)
            .filter((message) => message.type === "rttOutput" && message.channel === channel)
            .map((message) => message.text)
            .join("");
};
// The panel's latest view of the channels.
const panelChannels = (panel) =>
    panel.messages.filter((message) => message.type === "rttPanelStatus").at(-1)?.channels || [];

(async () => {
    await scenario("start shows the panel with one channel per up channel", async () => {
        const { service, panel } = makeService({ channels: twoChannels });
        await service.startCommand();
        assert.deepStrictEqual(panelChannels(panel), [
            { index: 0, name: "Terminal", generation: 1, active: true, hasInput: true },
            { index: 2, name: "Log", generation: 1, active: true, hasInput: false }
        ]);
        assert.ok(panel.visible > 0, "the panel tab appears");
        assert.deepStrictEqual(panel.reveals, [true], "a user start brings it forward without taking focus");
        await service.stopCommand();
        assertColumn(panelChannels(panel), "active", [false, false], "stopped channels stay listed");
    });

    await scenario("unconfirmed OpenOCD exit closes terminal input and keeps Stop retryable", async () => {
        const { service, controller, panel, notices, cleared, posted } = makeService();
        await service.startCommand();
        const originalStop = controller.stop;
        const error = Object.assign(new Error("OpenOCD exit is unconfirmed"), { code: "PROBE_EXIT_UNCONFIRMED" });
        controller.stop = async () => {
            controller.setState("stop-failed", { reason: "user-stopped", error });
            throw error;
        };
        await assert.rejects(service.stopCommand(), { code: "PROBE_EXIT_UNCONFIRMED", reported: true });
        assert.strictEqual(posted.at(-1).state, "stop-failed");
        assert.strictEqual(notices.at(-1).error.i18nKey, "live.exitUnconfirmed");
        assert.strictEqual(panelChannels(panel)[0].active, false);
        controller.stop = originalStop;
        await service.stopCommand();
        assert.strictEqual(posted.at(-1).state, "stopped");
        assert.strictEqual(cleared.at(-1), "rtt");
    });

    await scenario("channel data reaches the terminal as CRLF terminal text", async () => {
        const { service, controller, clock, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, Buffer.from("hello\nwor"));
        await clock.advance(50);
        controller.emit(0, Buffer.from("ld\r\n"));
        await clock.advance(50);
        assert.strictEqual(fired(), "hello\r\nworld\r\n");
        await service.stopCommand();
    });

    await scenario("UTF-8 split across chunks is joined before it is shown", async () => {
        const { service, controller, clock, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, Buffer.from("度"));
        await clock.advance(50);
        controller.emit(0, Buffer.from("r\n"));
        await clock.advance(50);
        assert.strictEqual(fired(), "度r\r\n");
        await service.stopCommand();
    });

    await scenario("host timestamps prefix each line when enabled", async () => {
        const { service, controller, clock, panel } = makeService({ settings: { timestamps: true } });
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, Buffer.from("a\nb\n"));
        await clock.advance(50);
        const stamp = `[${formatTimestamp(clock.now())}] `;
        assert.strictEqual(fired(), `${stamp}a\r\n${stamp}b\r\n`);
        await service.stopCommand();
    });

    await scenario("sendInput sends a line, shows it in the panel and keeps the history", async () => {
        const { service, controller, panel, posted } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        assert.deepStrictEqual(service.sendInput(0, "help"), { ok: true });
        assert.deepStrictEqual(controller.writes, [{ channel: 0, data: "help\n" }]);
        assert.strictEqual(fired(), "\x1b[2m> help\x1b[0m\r\n");
        const status = panel.messages.filter((message) => message.type === "rttPanelStatus").at(-1);
        assert.deepStrictEqual(status.history, { 0: ["help"] }, "the panel walks the history with Up and Down");
        assert.strictEqual(posted.at(-1).view.history, undefined, "the sidebar has no input box any more");
        service.sendInput(0, "quiet", { echo: false });
        assert.ok(!fired().includes("quiet"));
        await service.stopCommand();
    });

    await scenario("sendInput refuses what cannot be sent and says why", async () => {
        const { service, controller, panel } = makeService();
        assert.strictEqual(service.sendInput(0, "x").ok, false, "RTT is not running");
        await service.startCommand();
        assert.strictEqual(service.sendInput(7, "x").ok, false, "unknown channel");
        const tooLong = service.sendInput(0, "x".repeat(5000));
        assert.strictEqual(tooLong.ok, false);
        assert.strictEqual(tooLong.message.includes("rtt.inputTooLong"), true);
        controller.write = () => {
            throw new Error("boom");
        };
        const failed = service.sendInput(0, "x");
        assert.strictEqual(failed.ok, false);
        assert.ok(failed.message.includes("boom"));
        assert.ok(!service._history.has(0), "a refused line is not remembered");
        assert.strictEqual(outputOf(panel, 0)(), "");
        await service.stopCommand();
    });

    await scenario("native input appears only after acknowledgment and reports an uncertain result", async () => {
        const { service, controller, panel } = makeService();
        await service.startCommand();
        let acknowledge;
        controller.write = () => new Promise((resolve) => (acknowledge = resolve));
        const pending = service.sendInput(0, "status");
        const output = outputOf(panel, 0);
        assert.equal(output(), "");
        acknowledge(7);
        assert.deepStrictEqual(await pending, { ok: true });
        assert.match(output(), /status/);
        controller.write = async () => {
            throw Object.assign(new Error("link lost"), { details: { resultUnknown: true } });
        };
        const failed = await service.sendRaw(0, "x");
        assert.equal(failed.message, "rtt.writeFailed: rtt.err.inputUnknown");
        assert.deepStrictEqual(service._history.get(0), ["status"]);
        await service.stopCommand();
    });

    await scenario("A partial native line keeps the exact unsent UTF-8 bytes for explicit submission", async () => {
        const { service, controller, panel } = makeService();
        await service.startCommand();
        const sent = [];
        controller.write = async (_channel, bytes) => {
            sent.push([...bytes]);
            return sent.length === 1 ? 1 : bytes.length;
        };
        const output = outputOf(panel, 0);
        const initial = await service.sendInput(0, "é");
        assert.equal(initial.resume, true);
        assert.equal(output(), "");
        assert.deepStrictEqual(await service.sendInput(0, "é", { resume: true }), { ok: true });
        assert.deepStrictEqual(sent, [
            [0xc3, 0xa9, 0x0a],
            [0xa9, 0x0a]
        ]);
        assert.match(output(), /é/);
        await service.stopCommand();
    });

    await scenario("the panel route validates a typed line and reports how it ended", async () => {
        const { createRttPanelHandler } = require("../src/controllers/rttPanelRoutes");
        const { service, panel } = makeService();
        await service.startCommand();
        const replies = [];
        const route = createRttPanelHandler(
            { _rttTerminals: service, _t: (key) => key },
            { _view: { webview: { postMessage: (message) => replies.push(message) } } },
            { window: {} }
        );
        const fired = outputOf(panel, 0);
        await route({ type: "rttSend", id: 1, channel: 0, text: "ping" });
        assert.deepStrictEqual(replies.at(-1), { type: "rttSendResult", id: 1, ok: true, message: undefined });
        assert.strictEqual(fired(), "\x1b[2m> ping\x1b[0m\r\n");
        for (const bad of [
            { channel: "0", text: "x" },
            { channel: -1, text: "x" },
            { channel: 0, text: 5 },
            { channel: 0, text: "a\x1bb" },
            { channel: 0, text: "x".repeat(MAX_INPUT_BYTES + 1) }
        ]) {
            await route({ type: "rttSend", id: 2, ...bad });
            assert.deepStrictEqual(replies.at(-1), {
                type: "rttSendResult",
                id: 2,
                ok: false,
                message: "rtt.input.invalid"
            });
        }
        await service.stopCommand();
    });

    await scenario("the line ending setting applies to the next line", async () => {
        const settings = { inputLineEnding: "crlf" };
        const { service, controller } = makeService({ settings });
        await service.startCommand();
        service.sendInput(0, "a");
        settings.inputLineEnding = "none";
        service.sendInput(0, "");
        service.sendInput(0, "b");
        settings.inputLineEnding = "cr";
        service.sendInput(0, "c");
        assertColumn(controller.writes, "data", ["a\r\n", "b", "c\r"]);
        await service.stopCommand();
    });

    await scenario("raw input sends keystrokes at once with no local echo", async () => {
        const { service, controller, panel } = makeService({ settings: { inputMode: "raw" } });
        await service.startCommand();
        assert.strictEqual(
            panel.messages.filter((message) => message.type === "rttPanelStatus").at(-1).inputMode,
            "raw",
            "the panel swaps its input box for keystrokes"
        );
        const fired = outputOf(panel, 0);
        for (const key of ["a", "\u0003", "\u001b[A", "\r"])
            assert.deepStrictEqual(service.sendRaw(0, key), { ok: true });
        assertColumn(controller.writes, "data", ["a", "\u0003", "\u001b[A", "\r"]);
        assert.strictEqual(fired(), "");
        await service.stopCommand();
    });

    await scenario("raw panel input must still match the live buffer generation at delivery", async () => {
        const settings = { inputMode: "raw" };
        const { service, controller, panel, clock } = makeService({ settings });
        await service.startCommand();
        const generation = service.panelSnapshot().channels[0].generation;
        assert.strictEqual(generation, 1);
        controller.emit(0, "query");
        await clock.advance(50);
        assert.strictEqual(panel.messages.findLast((m) => m.type === "rttOutput").generation, generation);
        controller.reattach();
        const next = panelChannels(panel)[0].generation;
        assert.strictEqual(next, 2);
        assert.strictEqual(service.sendRaw(0, "old", generation).ok, false);
        assert.strictEqual(service.sendRaw(0, "new", next).ok, true);
        settings.inputMode = "line";
        assert.strictEqual(service.sendRaw(0, "late", next).ok, false);
        assert.deepStrictEqual(controller.writes, [{ channel: 0, data: "new" }]);
        await service.stopCommand();
    });

    await scenario("raw input over the down buffer is refused whole", async () => {
        const { service, controller } = makeService({ channels: twoChannels, settings: { inputMode: "raw" } });
        await service.startCommand();
        const tooLong = service.sendRaw(0, "x".repeat(16));
        assert.deepStrictEqual(controller.writes, []);
        assert.strictEqual(tooLong.ok, false);
        assert.ok(tooLong.message.includes("rtt.inputTooLong 16"));
        assert.strictEqual(service.sendRaw(2, "x").message, "rtt.inputUnavailable");
        assert.deepStrictEqual(controller.writes, [], "a channel with no down buffer sends nothing");
        controller.write = () => {
            throw Object.assign(new Error("lost"), { code: "RTT_CHANNEL_DISCONNECTED" });
        };
        assert.strictEqual(service.sendRaw(0, "y").message, "rtt.writeFailed: rtt.err.channelDisconnected");
        await service.stopCommand();
        assert.strictEqual(service.sendRaw(0, "y").message, "rtt.err.notRunning");
    });

    await scenario(
        "input goes to the mapped down channel's size, and the write stays addressed by up channel",
        async () => {
            const channels = {
                up: [{ ...oneChannel.up[0], downChannel: 1 }],
                down: [
                    { index: 0, size: 0 },
                    { index: 1, size: 8 }
                ]
            };
            const { service, controller } = makeService({ channels });
            await service.startCommand();
            service.sendInput(0, "hi");
            assert.deepStrictEqual(controller.writes, [{ channel: 0, data: "hi\n" }]);
            await service.stopCommand();
        }
    );

    await scenario("a channel's format and encoding choose its formatter", async () => {
        const channels = {
            up: [
                { ...oneChannel.up[0], format: "text", encoding: "gbk" },
                { index: 1, name: "Bin", size: 64, format: "hex", encoding: "utf-8" },
                { index: 2, name: "Shell", size: 64, format: "raw", encoding: "utf-8" }
            ],
            down: []
        };
        const { service, controller, clock, panel } = makeService({ channels });
        await service.startCommand();
        const fired = [0, 1, 2].map((channel) => outputOf(panel, channel));
        controller.emit(0, Buffer.of(0xce, 0xc2, 0x0a));
        controller.emit(1, Buffer.of(0x41));
        controller.emit(2, Buffer.from("\x1b[2J\n"));
        await clock.advance(100);
        assert.strictEqual(fired[0](), "温\r\n");
        assert.strictEqual(fired[1](), `00000000  41${" ".repeat(45)}  |A|\r\n`);
        assert.strictEqual(fired[2](), "\x1b[2J\n");
        await service.stopCommand();
    });

    await scenario("virtual terminals apply only to channel 0 and follow the setting", async () => {
        const marked = Buffer.concat([Buffer.of(0xff, 0x31), Buffer.from("x\n")]);
        const run = async (settings) => {
            const { service, controller, clock, panel } = makeService({ channels: twoChannels, settings });
            await service.startCommand();
            const fired = [0, 2].map((channel) => outputOf(panel, channel));
            for (const channel of [0, 2]) controller.emit(channel, marked);
            await clock.advance(100);
            const text = fired.map((read) => read());
            await service.stopCommand();
            return text;
        };
        const [first, second] = await run({});
        assert.strictEqual(first, "[T1] x\r\n");
        assert.ok(!second.includes("[T1]"));
        assert.ok(!(await run({ virtualTerminals: false }))[0].includes("[T1]"));
    });

    await scenario("with timestamps, arriving bytes take their time at once", async () => {
        const { service, controller, clock, panel } = makeService({ settings: { timestamps: true } });
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, "a\n");
        service.dataArrived(0);
        assert.strictEqual(fired(), `[${formatTimestamp(clock.now())}] a\r\n`);
        service.dataArrived(9);
        await service.stopCommand();
    });

    await scenario("without timestamps, arriving bytes wait for the tick", async () => {
        const { service, controller, clock, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, "a\n");
        service.dataArrived(0);
        assert.strictEqual(fired(), "");
        await clock.advance(100);
        assert.strictEqual(fired(), "a\r\n");
        await service.stopCommand();
    });

    await scenario("a gap finishes the partial line before its marker", async () => {
        const { service, controller, clock, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, "partial\r");
        await clock.advance(100);
        const read = controller.read;
        controller.read = (channel, request) => {
            controller.read = read;
            return { ...read(channel, request), droppedBytes: 4 };
        };
        controller.emit(0, "x");
        await clock.advance(100);
        const text = fired();
        assert.ok(text.indexOf("partial\r") < text.indexOf("rtt.termGap"));
        assert.ok(text.endsWith("x"));
        await service.stopCommand();
    });

    await scenario("a raw log holds the channel's bytes and none of the terminal's text", async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rtt-raw-"));
        const file = path.join(directory, "rtt.bin");
        const settings = { logFile: file, logRaw: true, timestamps: true };
        const { service, controller, clock } = makeService({ settings });
        await service.startCommand();
        const bytes = Buffer.of(0x00, 0xff, 0x0a, 0x80);
        controller.emit(0, bytes);
        await clock.advance(100);
        await service.stopCommand();
        await service.dispose();
        assert.deepStrictEqual(fs.readFileSync(file), bytes);
        fs.rmSync(directory, { recursive: true, force: true });
    });

    await scenario("automatic start keeps focus and reports a failure without throwing", async () => {
        const { service, controller, notices, panel } = makeService();
        const status = await service.startAutoCommand();
        assert.strictEqual(status.state, "running");
        assert.deepStrictEqual(panel.reveals, [], "the tab appears but is not brought forward");
        assert.ok(panel.visible > 0);
        await service.stopCommand();
        controller.start = async () => {
            throw Object.assign(new Error("nope"), { code: "RTT_INVALID_CHANNELS" });
        };
        assert.strictEqual(await service.startAutoCommand(), false);
        assert.strictEqual(notices.length, 1);
    });

    await scenario("input without a down buffer is refused and writes nothing", async () => {
        const channels = { up: oneChannel.up, down: [] };
        const { service, controller, notices, panel } = makeService({ channels });
        await service.startCommand();
        const fired = outputOf(panel, 0);
        assert.deepStrictEqual(service.sendInput(0, "hi"), { ok: false, message: "rtt.inputUnavailable" });
        assert.deepStrictEqual(controller.writes, []);
        assert.strictEqual(fired(), "");
        assert.deepStrictEqual(panelChannels(panel)[0].hasInput, false, "the panel disables its box");
        assert.deepStrictEqual(notices, [], "the problem stays next to the box it was typed in");
        await service.stopCommand();
    });

    await scenario("a write failure names its cause", async () => {
        const { service, controller, notices, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.write = () => {
            throw Object.assign(new Error("RTT channel 0 lost its data connection"), {
                code: "RTT_CHANNEL_DISCONNECTED"
            });
        };
        assert.strictEqual(service.sendInput(0, "hi").message, "rtt.writeFailed: rtt.err.channelDisconnected");
        assert.strictEqual(fired(), "", "nothing is echoed for a line that did not go out");
        assert.deepStrictEqual(notices, []);
        await service.stopCommand();
    });

    await scenario("stopping flushes the formatter, marks the stop and keeps the channel", async () => {
        const { service, controller, clock, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, Buffer.from("tail")); // No newline: the flush emits it on close.
        await clock.advance(50);
        await service.stopCommand();
        assert.ok(fired().endsWith("tail\r\nrtt.termStopped\r\n"), `unexpected tail: ${JSON.stringify(fired())}`);
        assert.strictEqual(service.panelSnapshot().channels[0].text, fired(), "the output stays readable");
        assert.strictEqual(service.sendInput(0, "ignored").ok, false);
        assert.deepStrictEqual(controller.writes, [], "a stopped channel takes no input");
        const afterStop = fired();
        controller.emit(0, Buffer.from("late\n"));
        await clock.advance(200);
        assert.strictEqual(fired(), afterStop, "polling stops with the terminal");
    });

    await scenario("a yield pauses the terminals and a re-attach marks the boundary", async () => {
        const { service, controller, clock, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, Buffer.from("before\n"));
        await clock.advance(50);
        controller.setState("pending-host", { yieldedFor: "download" });
        assert.ok(fired().includes("rtt.termPending"), "the pause is shown in the terminal");
        controller.emit(0, Buffer.from("dropped")); // No polling while pending: nothing is read.
        await clock.advance(200);
        controller.setState("running");
        controller.reattach();
        assert.ok(fired().includes("rtt.termReattached"), "the re-attach is shown in the terminal");
        controller.emit(0, Buffer.from("after\n"));
        await clock.advance(50);
        assert.ok(fired().endsWith("after\r\n"), "data flows again from the new attachment");
        await service.stopCommand();
    });

    await scenario("showTerminals reports when nothing runs", async () => {
        const { service, notices } = makeService();
        assert.strictEqual(service.showTerminals(), false);
        assert.deepStrictEqual(notices, [{ level: "warning", key: "rtt.err.notRunning" }]);
    });

    await scenario("a start failure maps its code to an i18n key", async () => {
        const { service, controller, notices } = makeService();
        controller.start = async () => {
            throw Object.assign(new Error("Select the probe and target before starting RTT"), {
                code: "CONFIG_INCOMPLETE"
            });
        };
        assert.strictEqual(await service.startCommand(), false);
        const notice = notices.find((entry) => entry.titleKey === "notice.rttStartFailed");
        assert.ok(notice, "the failure is noticed");
        assert.strictEqual(notice.error.i18nKey, "rtt.err.configIncomplete");
    });

    await scenario("Agent starts reveal the same panel and propagate noticed failures once", async () => {
        const { service, controller, notices, panel } = makeService();
        const status = await service.startAgentCommand();
        assert.strictEqual(status.state, "running");
        assert.deepStrictEqual(panel.reveals, [true]);
        await service.stopCommand();
        const failure = Object.assign(new Error("start timed out"), { code: "RTT_START_TIMEOUT" });
        controller.start = async () => {
            controller.setState("starting");
            controller.setState("stopped", { reason: "start-failed", error: failure });
            throw failure;
        };
        const before = notices.length;
        await assert.rejects(service.startAgentCommand(), (error) => error === failure);
        assert.strictEqual(notices.length, before + 1, "the catch does not duplicate the status notice");
        service.dispose();
    });

    await scenario("a restart reuses the stopped channel and marks the boundary", async () => {
        const { service, controller, clock, posted, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        await service.stopCommand();
        assert.strictEqual(posted.at(-1).view.terminals, 1, "the stopped channel can still be shown");
        assert.strictEqual(service.showTerminals(), true);
        assert.deepStrictEqual(panel.reveals.at(-1), false, "the sidebar button focuses the panel");
        await service.startCommand();
        assert.strictEqual(panelChannels(panel).length, 1, "no second channel appears");
        controller.emit(0, "again\n");
        await clock.advance(50);
        assert.ok(fired().includes("rtt.termStopped\r\n\r\nrtt.termReattached\r\nagain\r\n"), JSON.stringify(fired()));
        await service.stopCommand();
    });

    await scenario("a renamed channel keeps its text and a vanished one leaves at the next start", async () => {
        const channels = { up: [{ ...twoChannels.up[0] }, { ...twoChannels.up[1] }], down: [] };
        const { service, controller, clock, panel } = makeService({ channels });
        await service.startCommand();
        controller.emit(0, "kept\n");
        await clock.advance(50);
        await service.stopCommand();
        channels.up[0].name = "Console";
        channels.up.pop();
        await service.startCommand();
        assert.deepStrictEqual(panelChannels(panel), [
            { index: 0, name: "Console", generation: 2, active: true, hasInput: false }
        ]);
        assert.ok(service.panelSnapshot().channels[0].text.startsWith("kept\r\n"));
        await service.stopCommand();
    });

    await scenario("the snapshot rebuilds the panel, keeps a bounded scrollback and forgets cleared text", async () => {
        const { service, controller, clock, panel } = makeService({ channels: twoChannels });
        await service.startCommand();
        controller.emit(0, "a\n");
        controller.emit(2, "b\n");
        await clock.advance(50);
        const snapshot = service.panelSnapshot();
        assert.strictEqual(snapshot.type, "rttPanelSnapshot");
        assert.deepStrictEqual(
            snapshot.channels.map((channel) => [channel.index, channel.text]),
            [
                [0, "a\r\n"],
                [2, "b\r\n"]
            ]
        );
        service.clearChannel(0);
        service.clearChannel(9);
        assert.strictEqual(service.panelSnapshot().channels[0].text, "");
        for (let index = 0; index < 20; index++) {
            controller.emit(2, `${index}`.padEnd(64 * 1024, "y") + "\n");
            await clock.advance(50);
        }
        const text = service.panelSnapshot().channels[1].text;
        assert.ok(text.length <= 1024 * 1024, `scrollback ${text.length}`);
        assert.ok(/^\d+y/.test(text), "the scrollback is cut at a line start");
        assert.ok(panel.messages.every((message) => message.type !== "rttOutput" || message.text));
        await service.stopCommand();
    });

    await scenario("a panel that throws does not break the channel", async () => {
        const { service, controller, clock, panel } = makeService();
        panel.post = () => {
            throw new Error("view gone");
        };
        panel.reveal = async () => {
            throw new Error("view gone");
        };
        await service.startCommand();
        controller.emit(0, "a\n");
        await clock.advance(50);
        assert.strictEqual(service.panelSnapshot().channels[0].text, "a\r\n");
        await service.stopCommand();
    });

    await scenario("the terminal's last line names why RTT ended", async () => {
        for (const [options, expected] of [
            [{ reason: "host-ended" }, "rtt.termHostEnded\r\n"],
            [{ reason: "host-lost" }, "rtt.termHostLost\r\n"],
            [
                { reason: "start-failed", error: { code: "RTT_START_TIMEOUT", message: "x" } },
                "rtt.termStopped\r\nrtt.err.startTimeout\r\n"
            ],
            [
                { reason: "resume-failed", error: { code: "OTHER", message: "raw text" } },
                "rtt.termStopped\r\nraw text\r\n"
            ]
        ]) {
            const { service, controller, panel } = makeService();
            await service.startCommand();
            const fired = outputOf(panel, 0);
            controller.setState("stopped", options);
            assert.ok(fired().endsWith(expected), JSON.stringify(fired()));
        }
    });

    await scenario("a failure the user did not start reaches the notice box once", async () => {
        const { service, controller, notices, posted } = makeService();
        await service.startCommand();
        controller.setState("starting");
        const error = { code: "RTT_START_TIMEOUT", message: "gave up" };
        controller.setState("stopped", { reason: "start-failed", error });
        controller.setState("stopped", { reason: "start-failed", error });
        assert.strictEqual(notices.length, 1);
        assertFields(notices[0], { titleKey: "notice.rttStartFailed", level: "error" });
        assert.strictEqual(notices[0].error.i18nKey, "rtt.err.startTimeout");
        assert.strictEqual(posted.at(-1).state, "stopped");
        controller.setState("running");
        controller.setState("stopped", { reason: "resume-failed", error: { code: "X", message: "m" } });
        assert.strictEqual(notices.at(-1).titleKey, "notice.rttStopped");
        controller.setState("running");
        controller.setState("stopped", { reason: "host-lost" });
        assert.deepStrictEqual(notices.at(-1), { level: "warning", key: "rtt.err.hostLost" });
        const before = notices.length;
        controller.setState("running");
        controller.setState("stopped", { reason: "host-ended" });
        controller.setState("running");
        await service.stopCommand();
        assert.strictEqual(notices.length, before, "planned stops are not failures");
    });

    await scenario("a start that fails after attaching reports once and clears earlier notices", async () => {
        const { service, controller, notices, cleared } = makeService();
        const failure = Object.assign(new Error("gave up"), { code: "RTT_START_TIMEOUT" });
        controller.start = async () => {
            controller.setState("starting");
            controller.setState("stopped", {
                reason: "start-failed",
                error: { code: failure.code, message: failure.message }
            });
            throw failure;
        };
        assert.strictEqual(await service.startCommand(), false);
        assert.strictEqual(notices.length, 1);
        assert.deepStrictEqual(cleared, ["rtt", "rtt-channels", "rtt-log"]);
    });

    await scenario("conditions of a running attachment warn once each", async () => {
        const { service, controller, notices, noticeIds, cleared } = makeService();
        await service.startCommand();
        const error = { code: "RTT_CHANNEL_DISCONNECTED", message: "lost" };
        controller.setState("running", { error });
        controller.setState("running", { error });
        assert.strictEqual(notices.length, 1);
        assert.strictEqual(notices[0].error.i18nKey, "rtt.err.channelDisconnected");
        controller.setState("running", { missingChannels: [3, 5] });
        controller.setState("running", { missingChannels: [3, 5] });
        assert.strictEqual(notices.length, 2);
        assert.deepStrictEqual(notices[1].params, { channels: "3, 5" });
        assert.strictEqual(noticeIds[1], "rtt-channels");
        controller.setState("pending-host");
        cleared.length = 0;
        controller.setState("running");
        assert.deepStrictEqual(cleared, ["rtt", "rtt-channels"], "a resumed attachment starts clean");
        await service.stopCommand();
    });

    await scenario("showTerminals says the terminals are coming while RTT starts", async () => {
        const { service, controller, notices } = makeService();
        controller.setState("starting");
        assert.strictEqual(service.showTerminals(), false);
        assert.deepStrictEqual(notices, [{ level: "info", key: "rtt.terminalsPending" }]);
    });

    await scenario("a yield is noted once however many states it passes through", async () => {
        const { service, controller, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.setState("pending-host", { reason: "yielded" });
        controller.setState("pending-host", { reason: "host-switched" });
        controller.setState("starting");
        assert.strictEqual(fired().split("rtt.termPending").length - 1, 1);
        controller.setState("running");
        controller.setState("pending-host");
        assert.strictEqual(fired().split("rtt.termPending").length - 1, 2, "the next yield notes again");
        controller.setState("running");
        await service.stopCommand();
    });

    await scenario("a line that cannot fit the down buffer is refused whole", async () => {
        const channels = { up: oneChannel.up, down: [{ index: 0, size: 16 }] };
        const { service, controller } = makeService({ channels });
        await service.startCommand();
        const refused = service.sendInput(0, "x".repeat(15));
        assert.deepStrictEqual(controller.writes, []);
        assert.ok(refused.message.includes("rtt.inputTooLong"));
        service.sendInput(0, "x".repeat(14));
        assert.strictEqual(controller.writes[0].data.length, 15, "size minus one fits");
        await service.stopCommand();
    });

    await scenario(
        "Agent input is refused with codes when it cannot be delivered and is echoed as the Agent's",
        async () => {
            const channels = { up: twoChannels.up, down: [{ index: 0, size: 8 }] };
            const { service, controller, panel } = makeService({ channels, settings: { inputLineEnding: "crlf" } });
            throwsCode(() => service.writeAgentInput(0, Buffer.from("a")), "RTT_NOT_RUNNING");
            await service.startCommand();
            const fired = outputOf(panel, 0);
            assert.strictEqual(service.configuredLineEnding(), "\r\n");
            throwsCode(() => service.writeAgentInput(2, Buffer.from("a")), "RTT_INPUT_UNAVAILABLE");
            throwsCode(() => service.writeAgentInput(1, Buffer.from("a")), "RTT_UNKNOWN_CHANNEL");
            assert.throws(
                () => service.writeAgentInput(0, Buffer.from("12345678")),
                (error) => error.code === "RTT_WRITE_TOO_LARGE" && error.details.maxBytes === 7
            );
            assert.deepStrictEqual(controller.writes, [], "a refused input sends nothing");
            assert.deepStrictEqual(service.writeAgentInput(0, Buffer.from("ls\r\n"), { echo: "ls" }), {
                bytes: 4,
                maxBytes: 7
            });
            service.writeAgentInput(0, Buffer.from([3]));
            assertColumn(controller.writes, "data", ["ls\r\n", "\x03"]);
            assert.strictEqual(fired().split("rtt.agentInputEcho").length - 1, 1, "only text input is echoed");
            await service.stopCommand();
        }
    );

    await scenario("a broken log path reports once until its settings change", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-term-"));
        const logFile = path.join(dir, "missing", "rtt.log");
        const settings = { logFile };
        try {
            const { service, controller, clock, notices, noticeIds, cleared } = makeService({ settings });
            await service.startCommand();
            controller.emit(0, "a\n");
            await clock.advance(50);
            controller.setState("running");
            controller.emit(0, "b\n");
            await clock.advance(50);
            controller.setState("running");
            controller.emit(0, "c\n");
            await clock.advance(50);
            assert.strictEqual(notices.filter((notice) => notice.key === "rtt.logFailed").length, 1);
            assert.strictEqual(noticeIds[0], "rtt-log");
            fs.mkdirSync(path.dirname(logFile));
            controller.emit(0, "d\n");
            await clock.advance(50);
            assert.strictEqual(fs.existsSync(logFile), false, "the failed path stays off");
            service.settingsChanged();
            assert.ok(cleared.includes("rtt-log"));
            controller.emit(0, "e\n");
            await clock.advance(50);
            assert.strictEqual(fs.readFileSync(logFile, "utf8"), "e\r\n");
            await service.stopCommand();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await scenario("saving without a resolvable directory warns where the log would be", async () => {
        const settings = { logEnabled: true, logDirectory: "" };
        const { service, notices, noticeIds, posted } = makeService({ settings });
        await service.startCommand();
        assert.deepStrictEqual(notices, [{ level: "warning", key: "rtt.logNoDirectory" }]);
        assert.strictEqual(noticeIds[0], "rtt-log");
        service.settingsChanged();
        assert.strictEqual(notices.length, 2);
        assert.deepStrictEqual(posted.at(-1).view.log, { enabled: true, directory: "", file: "" });
        await service.stopCommand();
    });

    await scenario("a stopped channel no longer counts towards the per-channel log names", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-term-"));
        const channels = { up: [...twoChannels.up], down: [] };
        try {
            const logFile = path.join(dir, "rtt.log");
            const { service, controller, clock } = makeService({ channels, settings: { logFile } });
            await service.startCommand();
            await service.stopCommand();
            channels.up = [channels.up[0]];
            await service.startCommand();
            controller.emit(0, "one\n");
            await clock.advance(50);
            await service.stopCommand();
            assert.ok(fs.readFileSync(logFile, "utf8").endsWith("one\r\n"));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await scenario("settings reach the sidebar with the status", async () => {
        const settings = { timestamps: false, logEnabled: false, logDirectory: "C:/logs" };
        const { service, posted } = makeService({ settings });
        service.postStatus();
        assert.deepStrictEqual(posted.at(-1).view, {
            selectedChannels: [0],
            terminals: 0,
            timestamps: false,
            log: { enabled: false, directory: "C:/logs", file: "" }
        });
        settings.timestamps = true;
        service.settingsChanged();
        assert.strictEqual(posted.at(-1).view.timestamps, true);
    });

    await scenario("the log file records plain text, one file per channel", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-term-"));
        try {
            const logFile = path.join(dir, "rtt.log");
            const { service, controller, clock } = makeService({
                channels: twoChannels,
                settings: { logFile, logMaxBytes: 1024 * 1024 }
            });
            await service.startCommand();
            controller.emit(0, Buffer.from("\x1b[31mred\x1b[0m line\n"));
            controller.emit(2, Buffer.from("second\n"));
            await clock.advance(50);
            await service.stopCommand();
            assert.strictEqual(fs.readFileSync(path.join(dir, "rtt-ch0.log"), "utf8"), "red line\r\n");
            assert.strictEqual(fs.readFileSync(path.join(dir, "rtt-ch2.log"), "utf8"), "second\r\n");
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await scenario("Agent recording uses the shared writers and refuses existing or redirected files", async () => {
        const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-workspace-"));
        const vscode = {
            workspace: {
                workspaceFolders: [{ uri: { fsPath: workspace } }],
                getConfiguration: () => ({ get: (_key, fallback) => fallback })
            }
        };
        const { service, controller, posted } = makeService({ channels: twoChannels, vscode });
        const agent = new RttAgentService({ _rtt: controller, _rttTerminals: service });
        try {
            await rejectsCode(
                agent.record({ action: "start", outputDirectory: "../escape" }),
                "PATH_OUTSIDE_WORKSPACE"
            );
            await rejectsCode(agent.record({ action: "start", outputDirectory: workspace }), "PATH_OUTSIDE_WORKSPACE");
            await rejectsCode(agent.record({ action: "start" }), "INVALID_PARAMS");
            await rejectsCode(agent.record({ action: "stop", raw: true }), "INVALID_PARAMS");
            const protectedFile = path.join(workspace, "protected.bin");
            fs.writeFileSync(protectedFile, "original");
            fs.mkdirSync(path.join(workspace, "existing"));
            await rejectsCode(
                agent.record({ action: "start", outputDirectory: "existing" }),
                "RTT_RECORDING_DIRECTORY_EXISTS"
            );
            const parentLink = path.join(workspace, "outside");
            fs.symlinkSync(path.dirname(workspace), parentLink, "junction");
            await rejectsCode(
                agent.record({ action: "start", outputDirectory: "outside/redirected" }),
                "PATH_OUTSIDE_WORKSPACE"
            );
            const armed = await agent.record({ action: "start", outputDirectory: "logs/session", raw: true });
            assert.strictEqual(armed.state, "stopped");
            assert.strictEqual(armed.recording.enabled, true);
            assert.deepStrictEqual(armed.recording.files, []);
            assert.strictEqual(posted.at(-1).view.log.enabled, true);
            const directory = armed.recording.outputDirectory;
            const redirectedFile = path.join(directory, "rtt-ch2.bin");
            fs.linkSync(protectedFile, redirectedFile);
            await service.startCommand();
            const data = Buffer.from([0, 255, 7]);
            controller.emit(0, data);
            controller.emit(2, data);
            const recording = agent.status().recording;
            assert.deepStrictEqual(recording.files, [{ channel: 0, path: path.join(directory, "rtt-ch0.bin") }]);
            assert.deepStrictEqual(recording.failedChannels, [2]);
            assert.strictEqual((await agent.record({ action: "stop" })).recording.enabled, false);
            assert.deepStrictEqual(fs.readFileSync(recording.files[0].path), data);
            assert.strictEqual(fs.readFileSync(protectedFile, "utf8"), "original");
            assert.strictEqual(agent.status().state, "running");
            assert.strictEqual(posted.at(-1).view.log.enabled, false);
        } finally {
            await service.stopCommand();
            fs.rmSync(workspace, { recursive: true, force: true });
        }
    });

    await scenario("Agent recording stop leaves user-configured and user-selected logs active", async () => {
        const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-recording-"));
        const configuredFile = path.join(workspace, "configured.log");
        const selectedFile = path.join(workspace, "selected.log");
        const settings = { logEnabled: true, logFile: configuredFile };
        const updates = [];
        const vscode = {
            ConfigurationTarget: { Workspace: 2 },
            workspace: {
                workspaceFolders: [{ uri: { fsPath: workspace } }],
                getConfiguration: () => ({
                    get: (key, fallback) => (key === "rtt.logFile.enabled" ? settings.logEnabled : fallback),
                    update: async (key, value, target) => {
                        updates.push({ key, value, target });
                        settings.logEnabled = value;
                    }
                })
            },
            window: { showSaveDialog: async () => ({ fsPath: selectedFile }) }
        };
        const { service, controller, clock } = makeService({ settings, vscode });
        const agent = new RttAgentService({ _rtt: controller, _rttTerminals: service });
        try {
            await service.startCommand();
            const configured = await agent.record({ action: "stop" });
            assert.strictEqual(configured.recording.enabled, true);
            assert.deepStrictEqual(updates, []);
            controller.emit(0, "configured\n");
            await clock.advance(50);
            assert.strictEqual(fs.readFileSync(configuredFile, "utf8"), "configured\r\n");

            assert.strictEqual(await service.saveLog(), false, "the terminal can stop a configured recording");
            assert.deepStrictEqual(updates, []);
            assert.equal(settings.logEnabled, true);
            assert.equal(service.agentSettings().recording.enabled, false);
            assert.strictEqual(await service.saveLog(), true);
            const selected = await agent.record({ action: "stop" });
            assert.strictEqual(selected.recording.enabled, true);
            assert.deepStrictEqual(selected.recording.files, [{ channel: 0, path: selectedFile }]);
            controller.emit(0, "selected\n");
            await clock.advance(50);
            assert.strictEqual(fs.readFileSync(selectedFile, "utf8"), "selected\r\n");
            assert.strictEqual(updates.length, 0);
        } finally {
            await service.stopCommand();
            fs.rmSync(workspace, { recursive: true, force: true });
        }
    });

    await scenario("Agent channel selection preserves channel options and restarts with Agent origin", async () => {
        const original = { index: 2, format: "hex", down: 3 };
        const config = new Map([["rtt.channels", [0, original]]]);
        const vscode = {
            ConfigurationTarget: { Workspace: 2 },
            workspace: {
                workspaceFolders: [{}],
                getConfiguration: () => ({
                    get: (key, fallback) => config.get(key) ?? fallback,
                    update: async (key, value) => config.set(key, value)
                })
            }
        };
        const { service, controller } = makeService({ channels: twoChannels, vscode });
        const effective = privateRttConfig(vscode);
        const configured = service._settings;
        service._settings = () => ({
            ...configured(),
            channels: effective.get("rtt.channels"),
            timestamps: effective.get("rtt.timestamps")
        });
        const agent = new RttAgentService({ _rtt: controller, _rttTerminals: service });
        try {
            await rejectsCode(agent.configure({ channels: [2, 2] }), "RTT_INVALID_CHANNELS");
            await rejectsCode(agent.configure({ channels: [2], timestamps: "yes" }), "INVALID_PARAMS");
            assert.deepStrictEqual(config.get("rtt.channels"), [0, original]);
            assert.deepStrictEqual((await agent.configure({ channels: [3, 2] })).selectedChannels, [2, 3]);
            assert.strictEqual(agent.status().state, "stopped");
            await service.startCommand();
            const generation = agent.status().buffers[0].generation;
            const updated = await agent.configure({ channels: [2, 0], timestamps: true });
            assert.deepStrictEqual(config.get("rtt.channels"), [0, original]);
            assert.deepStrictEqual(updated.selectedChannels, [0, 2]);
            assert.strictEqual(updated.timestamps, true);
            assert.notStrictEqual(updated.buffers[0].generation, generation);
            assert.strictEqual(controller.lastOrigin, "agent");
            const stable = await agent.configure({ channels: [2, 0] });
            assert.strictEqual(stable.buffers[0].generation, updated.buffers[0].generation);
        } finally {
            await service.stopCommand();
        }
    });

    await scenario(
        "An Agent channel change requiring UI mode authorization preserves the running attachment",
        async () => {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-mode-"));
            const original = { index: 0, mode: "trim" };
            const settings = {
                channels: [original],
                logEnabled: true,
                logRaw: true,
                logFile: path.join(directory, "capture.bin")
            };
            const updates = [];
            const vscode = {
                ConfigurationTarget: { Workspace: 2 },
                workspace: {
                    workspaceFolders: [{ uri: { fsPath: directory } }],
                    getConfiguration: () => ({
                        get: (key, fallback) => (key === "rtt.channels" ? settings.channels : fallback),
                        update: async (key, value) => {
                            updates.push(key);
                            if (key === "rtt.channels") settings.channels = value;
                        }
                    })
                }
            };
            const effective = privateRttConfig(vscode);
            const { service, controller, clock } = makeService({ settings, vscode });
            const agent = new RttAgentService({ _rtt: controller, _rttTerminals: service });
            try {
                await service.startCommand();
                controller.emit(0, "first");
                await clock.advance(50);
                const before = agent.status();
                const cursor = controller.read(0);
                assert.strictEqual((await agent.configure({ channels: [0] })).buffers[0].generation, cursor.generation);
                await rejectsCode(
                    agent.configure({ channels: [0, 1], timestamps: true }),
                    "RTT_MODE_REQUIRES_UI_START"
                );
                assert.deepStrictEqual(updates, []);
                assert.deepStrictEqual(settings.channels, [original]);
                assert.strictEqual(controller.lastOrigin, "user");
                assert.strictEqual(agent.status().state, "running");
                assert.deepStrictEqual(agent.status().buffers, before.buffers);
                assert.deepStrictEqual(agent.status().recording, before.recording);
                controller.emit(0, "second");
                const next = controller.read(0, { generation: cursor.generation, cursor: cursor.nextCursor });
                assert.strictEqual(next.reset, false);
                assert.strictEqual(next.data.toString(), "second");
                await clock.advance(50);
                assert.strictEqual(fs.readFileSync(settings.logFile, "utf8"), "firstsecond");
                await service.setChannels([0, 1], "user");
                assert.deepStrictEqual(effective.get("rtt.channels"), [original, 1]);
                assert.deepStrictEqual(updates, []);
                assert.notStrictEqual(agent.status().buffers[0].generation, cursor.generation);
            } finally {
                await service.stopCommand();
                fs.rmSync(directory, { recursive: true, force: true });
            }
        }
    );

    await scenario("a single channel logs to the configured path itself", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-term-"));
        try {
            const logFile = path.join(dir, "rtt.log");
            const { service, controller, clock } = makeService({ settings: { logFile } });
            await service.startCommand();
            controller.emit(0, Buffer.from("only\n"));
            await clock.advance(50);
            await service.stopCommand();
            assert.strictEqual(fs.readFileSync(logFile, "utf8"), "only\r\n");
            assert.deepStrictEqual(fs.readdirSync(dir), ["rtt.log"]);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await scenario("timestamp settings apply to the running terminals", async () => {
        const settings = { timestamps: false };
        const { service, controller, clock, panel } = makeService({ settings });
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, Buffer.from("plain\n"));
        await clock.advance(50);
        settings.timestamps = true;
        service.settingsChanged();
        controller.emit(0, Buffer.from("stamped\n"));
        await clock.advance(50);
        const stamp = `[${formatTimestamp(clock.now())}] `;
        assert.strictEqual(fired(), `plain\r\n${stamp}stamped\r\n`);
        await service.stopCommand();
    });

    await scenario("dispose closes the entries without stop notes", async () => {
        const { service, controller, clock, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, Buffer.from("x\n"));
        await clock.advance(50);
        service.dispose();
        assert.strictEqual(fired(), "x\r\n", "no stop line is added by dispose");
        assert.strictEqual(service.state, "stopped");
    });
    await scenario("UTF-8 input including Enter fits the controller byte cap", async () => {
        const { service, controller } = makeService();
        await service.startCommand();
        assert.ok(service.sendInput(0, "中".repeat(340)).ok);
        assert.strictEqual(Buffer.byteLength(controller.writes[0].data), MAX_INPUT_BYTES - 1);
        assert.ok(service.sendInput(0, "😀好").ok);
        assert.strictEqual(controller.writes[1].data, "😀好\n");
        await service.stopCommand();
    });

    await scenario("a session switch refuses input while paused and drops partial UTF-8 output", async () => {
        const { service, controller, clock, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, Buffer.from([0xe4, 0xb8]));
        await clock.advance(50);
        controller.setState("pending-host");
        assert.strictEqual(service.sendInput(0, "ignored").ok, false);
        controller.setState("running");
        controller.reattach();
        service.sendInput(0, "new", { echo: false });
        controller.emit(0, Buffer.from("new\n"));
        await clock.advance(50);
        assert.deepStrictEqual(controller.writes, [{ channel: 0, data: "new\n" }]);
        assert.ok(fired().endsWith("new\r\n"));
        assert.ok(!fired().includes("�"));
        await service.stopCommand();
    });

    await scenario("known generations count evictions before the first terminal poll", async () => {
        const { service, controller, clock, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, "x".repeat(300000));
        await clock.advance(50);
        assert.ok(fired().includes("rtt.termGap 37856\r\n"));
        assert.ok(!fired().includes("rtt.termReattached"), "initial retained history has no unknown boundary");
        await clock.advance(50);
        assert.strictEqual(fired().split("rtt.termGap").length - 1, 1, "the gap is counted once");
        await service.stopCommand();
    });

    await scenario(
        "empty reads report numeric gaps and unannounced generation resets in terminals and logs",
        async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-term-"));
            const logFile = path.join(dir, "rtt.log");
            const { service, controller, panel } = makeService({ settings: { logFile } });
            try {
                await service.startCommand();
                const fired = outputOf(panel, 0);
                let result = {
                    generation: 1,
                    cursor: 24,
                    nextCursor: 24,
                    droppedBytes: 24,
                    reset: false,
                    more: false,
                    data: Buffer.alloc(0)
                };
                controller.read = () => result;
                service.flush();
                result = { ...result, droppedBytes: 0 };
                service.flush();
                assert.strictEqual(fired(), "\r\nrtt.termGap 24\r\n");
                result = { ...result, generation: 2, cursor: 7, nextCursor: 7, reset: true };
                service.flush();
                assert.strictEqual(panelChannels(panel)[0].generation, 2);
                result = { ...result, reset: false };
                service.flush();
                const expected = "\r\nrtt.termGap 24\r\n\r\nrtt.termReattached\r\n\r\nrtt.termGap 7\r\n";
                assert.strictEqual(fired(), expected);
                assert.strictEqual(fs.readFileSync(logFile, "utf8"), expected);
                controller.notify(controller.status()); // The status reports generation 1, which is another boundary.
                assert.strictEqual(fired().split("rtt.termReattached").length - 1, 2);
            } finally {
                service.dispose();
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    );

    await scenario("status generation changes mark unknown gaps once and count the new history eviction", async () => {
        const { service, controller, clock, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.reattach();
        controller.emit(0, "x".repeat(300000));
        controller.notify(controller.status());
        await clock.advance(50);
        assert.ok(fired().startsWith("\r\nrtt.termReattached\r\n\r\nrtt.termGap 37856\r\n"));
        assert.strictEqual(fired().split("rtt.termReattached").length - 1, 1);
        await service.stopCommand();
    });

    await scenario("buffer overruns mark the gap and continue from retained data", async () => {
        const { service, controller, clock, panel } = makeService();
        await service.startCommand();
        const fired = outputOf(panel, 0);
        controller.emit(0, "first\n");
        await clock.advance(50);
        controller.emit(0, "x".repeat(300000));
        await clock.advance(50);
        assert.ok(fired().includes("rtt.termGap"));
        await service.stopCommand();
    });

    await scenario("logs strip ANSI across chunks, flush CR, and apply settings live", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-term-"));
        const settings = { logFile: path.join(dir, "rtt.log"), logMaxBytes: 32 };
        const { service, controller, clock } = makeService({ settings });
        try {
            await service.startCommand();
            for (const chunk of ["\x1b[3", "1mred\x1b]0;ti", "tle\x1b", "\\\x1b[0m\r"]) {
                controller.emit(0, chunk);
                await clock.advance(50);
            }
            service.dispose();
            assert.strictEqual(fs.readFileSync(settings.logFile, "utf8"), "red\r");
            await service.startCommand();
            settings.stripAnsi = false;
            service.settingsChanged();
            controller.emit(0, "\x1b[31mhi\x1b[0m\n");
            await clock.advance(50);
            assert.ok(fs.readFileSync(settings.logFile, "utf8").includes("\x1b[31m"));
            settings.logFile = "";
            service.settingsChanged();
            const bytes = fs.statSync(path.join(dir, "rtt.log")).size;
            controller.emit(0, "not logged");
            await clock.advance(50);
            assert.strictEqual(fs.statSync(path.join(dir, "rtt.log")).size, bytes);
        } finally {
            service.dispose();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    await scenario("timestamp and save commands update settings and respect dialog cancellation", async () => {
        const vscode = fakeVscode();
        const values = {};
        const updates = [];
        let selected;
        vscode.ConfigurationTarget = { Workspace: 2, Global: 1 };
        vscode.workspace = {
            workspaceFolders: [{ uri: { fsPath: "C:/work" } }],
            getConfiguration: () => ({
                get: (key, fallback) => values[key] ?? fallback,
                update: async (key, value, target) => {
                    values[key] = value;
                    updates.push({ key, value, target });
                }
            })
        };
        const dialogs = [];
        vscode.Uri = { file: (fsPath) => ({ fsPath }) };
        vscode.window.showSaveDialog = async (options) => (dialogs.push(options), selected);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rtt-save-"));
        const { service, clock, posted } = makeService({ vscode, settings: { logDirectory: "C:/work" } });
        const effective = privateRttConfig(vscode);
        await service.toggleTimestamps();
        assert.strictEqual(effective.get("rtt.timestamps"), true);
        assert.strictEqual(await service.saveLog(), false, "a cancelled dialog saves nothing");
        assert.deepStrictEqual(updates, []);
        assert.strictEqual(posted.at(-1)?.view?.log?.enabled ?? false, false);
        const stamp = new Date(clock.now());
        const two = (value) => String(value).padStart(2, "0");
        assert.strictEqual(
            dialogs[0].defaultUri.fsPath,
            path.join(
                "C:/work",
                `rtt-${stamp.getFullYear()}${two(stamp.getMonth() + 1)}${two(stamp.getDate())}-` +
                    `${two(stamp.getHours())}${two(stamp.getMinutes())}${two(stamp.getSeconds())}.log`
            ),
            "the first dialog offers a timestamped name in the configured folder"
        );
        try {
            const first = path.join(dir, "first.log");
            fs.writeFileSync(first, "old session");
            selected = { fsPath: first };
            assert.strictEqual(await service.saveLog(), true);
            assert.strictEqual(fs.existsSync(first), false, "a confirmed replacement starts an empty log");
            assert.deepStrictEqual(updates, [], "the chosen file is not written to the settings");
            assert.deepStrictEqual(posted.at(-1).view.log, { enabled: true, directory: dir, file: first });
            assert.strictEqual(service._settings().logFile, first);
            assert.strictEqual(await service.saveLog(), false, "clicking while saving stops");
            assert.strictEqual(posted.at(-1).view.log.enabled, false);
            assert.strictEqual(service._settings().logFile, "");
            selected = { fsPath: path.join(dir, "second.log") };
            await service.saveLog();
            assert.strictEqual(dialogs.length, 3, "every start asks for the file again");
            assert.strictEqual(path.dirname(dialogs[2].defaultUri.fsPath), dir, "starting in the folder used last");
            assert.strictEqual(service._settings().logFile, selected.fsPath);
            await service.saveLog();
            // A log the settings turned on is stopped by the button too.
            values["rtt.logFile.enabled"] = true;
            assert.strictEqual(await service.saveLog(), false);
            assert.strictEqual(values["rtt.logFile.enabled"], true);
            assert.strictEqual(dialogs.length, 3);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        vscode.workspace.workspaceFolders = [];
        await service.toggleTimestamps();
        assert.deepStrictEqual(updates, []);
        assert.equal(effective.get("rtt.timestamps"), false);
        service.dispose();
    });
    await scenario(
        "the channel picker offers firmware channels, keeps options and restarts a running RTT",
        async () => {
            const vscode = fakeVscode();
            const values = { "rtt.channels": [{ index: 0, mode: "trim" }] };
            const updates = [];
            const picks = [];
            let choose = () => undefined;
            let typed;
            vscode.ConfigurationTarget = { Workspace: 2, Global: 1 };
            vscode.workspace = {
                workspaceFolders: [{ uri: { fsPath: "C:/work" } }],
                getConfiguration: () => ({
                    get: (key, fallback) => values[key] ?? fallback,
                    update: async (key, value, target) => {
                        values[key] = value;
                        updates.push({ key, value, target });
                    }
                })
            };
            const effective = privateRttConfig(vscode);
            vscode.window.showQuickPick = async (items, options) => {
                picks.push({ items, options });
                return choose(items);
            };
            vscode.window.showInputBox = async (options) => {
                assert.strictEqual(options.validateInput("1, x"), "rtt.channelOtherInvalid");
                assert.strictEqual(options.validateInput("3，4"), null, "a full-width comma also separates");
                return typed;
            };
            const { service, controller, notices, posted } = makeService({
                vscode,
                channels: twoChannels,
                settings: {
                    get channels() {
                        return effective.get("rtt.channels");
                    }
                }
            });
            const status = controller.status.bind(controller);
            controller.status = () => ({ ...status(), firmwareChannels: [] });
            // Before RTT ever ran only the configured channels and the free-entry item are offered.
            assert.strictEqual(await service.selectChannels(), false, "a cancelled pick changes nothing");
            assert.deepStrictEqual(
                picks[0].items.map((item) => [item.label, item.picked === true]),
                [
                    ["rtt.channelPick", true],
                    ["rtt.channelOther", false]
                ]
            );
            assert.strictEqual(picks[0].options.placeHolder, "rtt.channelsPlaceholderUnknown");
            assert.deepStrictEqual(updates, []);

            await service.startCommand();
            controller.status = () => ({
                ...status(),
                firmwareChannels: twoChannels.up.map(({ index, name, size }) => ({ index, name, size }))
            });
            let starts = 0;
            const start = controller.start.bind(controller);
            controller.start = (...args) => (starts++, start(...args));
            choose = (items) => items.filter((item) => item.index !== undefined);
            assert.strictEqual(await service.selectChannels(), true);
            const offered = picks.at(-1).items;
            assert.deepStrictEqual(
                offered.map((item) => [item.index, item.description, item.picked]),
                [
                    [0, "Terminal", true],
                    [2, "Log", false],
                    [undefined, undefined, undefined]
                ]
            );
            assert.strictEqual(offered[1].detail, "rtt.channelSize");
            assert.deepStrictEqual(updates, []);
            assert.deepStrictEqual(effective.get("rtt.channels"), [{ index: 0, mode: "trim" }, 2]);
            assert.strictEqual(starts, 1, "a running RTT restarts with the new channels");
            assert.strictEqual(controller.status().state, "running");
            assert.deepStrictEqual(posted.at(-1).view.selectedChannels, [0, 2], "the card shows the new selection");

            assert.strictEqual(await service.selectChannels(), true, "the same selection is a no-op");
            assert.deepStrictEqual(updates, []);
            assert.strictEqual(starts, 1);

            // A channel the firmware has not listed can still be typed in; it is marked as not listed.
            typed = "5";
            choose = (items) => items.filter((item) => item.index === 2 || item.other);
            await service.stopCommand();
            assert.strictEqual(await service.selectChannels(), true);
            assert.deepStrictEqual(effective.get("rtt.channels"), [2, 5]);
            assert.strictEqual(starts, 1, "a stopped RTT is not started by the picker");
            assert.strictEqual(await service.selectChannels(), true);
            assert.strictEqual(picks.at(-1).items.find((item) => item.index === 5).description, "rtt.channelNotListed");

            choose = () => [];
            assert.strictEqual(await service.selectChannels(), false);
            assert.deepStrictEqual(notices.at(-1), { level: "warning", key: "rtt.channelsNone", params: { max: 16 } });
            typed = Array.from({ length: 17 }, (_, index) => index + 20).join(",");
            choose = (items) => items.filter((item) => item.other);
            assert.strictEqual(await service.selectChannels(), false);
            assert.strictEqual(notices.at(-1).key, "rtt.channelsTooMany");
            assert.deepStrictEqual(
                effective.get("rtt.channels"),
                [2, 5],
                "a rejected selection leaves the setting alone"
            );
            service.dispose();
        }
    );
    await scenario("composition resolves workspace log paths and forwards lifecycle statuses", async () => {
        const vscode = fakeVscode();
        const values = { "rtt.logFile.enabled": true, "rtt.logFile.directory": "logs" };
        vscode.workspace = {
            workspaceFolders: [{ uri: { fsPath: path.resolve("test-workspace") } }],
            getConfiguration: () => ({ get: (key, fallback) => values[key] ?? fallback })
        };
        const posted = [];
        const host = {
            _t: (key) => key,
            _notices: { notify() {}, clear() {} },
            _webviewView: { webview: { postMessage: (message) => posted.push(message) } }
        };
        const controller = createRttController(host, vscode, null);
        host._rtt = controller;
        host._rttTerminals = host._rttTerminalController = createRttTerminals(host, vscode);
        const settings = host._rttTerminals._settings();
        assert.strictEqual(settings.logFile, path.resolve("test-workspace", "logs", "rtt.log"));
        assert.strictEqual(settings.logEnabled, true);
        assert.strictEqual(settings.logDirectory, path.resolve("test-workspace", "logs"));
        assert.strictEqual(settings.logMaxBytes, 8 * 1024 * 1024);
        values["rtt.logFile.enabled"] = false;
        assert.strictEqual(host._rttTerminals._settings().logFile, "");
        host._rttTerminals.postStatus();
        controller.onStatus({ state: "stopped", error: { code: "RTT_INVALID_CHANNELS" } });
        assert.strictEqual(posted.at(-1).error.code, "RTT_INVALID_CHANNELS");
        controller.onBeforeStop();
        vscode.workspace.workspaceFolders = [];
        values["rtt.logFile.enabled"] = true;
        assert.strictEqual(host._rttTerminals._settings().logFile, "");
        values["rtt.logFile.directory"] = path.resolve("logs");
        assert.strictEqual(host._rttTerminals._settings().logFile, path.resolve("logs", "rtt.log"));
        host._rttTerminals.dispose();
    });

    await scenario("defmt raw recordings exclude bytes received before start and between recordings", async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-defmt-record-"));
        const { service, controller } = makeService({
            channels: { up: [{ ...oneChannel.up[0], format: "defmt", encoding: "utf-8" }], down: [] },
            vscode: { ...fakeVscode(), workspace: { workspaceFolders: [{ uri: { fsPath: tmp } }] } }
        });
        const decoded = new RttBuffer({ generation: 1 });
        controller.readDecoded = (_, request) => decoded.read(request);
        try {
            await controller.start();
            controller.emit(0, Buffer.of(1, 2));
            service.startAgentRecording("first", true);
            controller.emit(0, Buffer.of(3, 4));
            await service.stopRecording({ agentOnly: true });
            controller.emit(0, Buffer.of(5, 6));
            service.startAgentRecording("second", true);
            controller.emit(0, Buffer.of(7, 8));
            await service.stopRecording({ agentOnly: true });
            assert.deepStrictEqual(fs.readFileSync(path.join(tmp, "first", "rtt.bin")), Buffer.of(3, 4));
            assert.deepStrictEqual(fs.readFileSync(path.join(tmp, "second", "rtt.bin")), Buffer.of(7, 8));
        } finally {
            service.dispose();
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await scenario("defmt channel renders decoded colored output while raw log saves exact wire bytes", async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-defmt-term-"));
        try {
            const rawFile = path.join(tmp, "rtt.bin");
            const rawBuf = new RttBuffer({ generation: 1 });
            const decodedBuf = new RttBuffer({ generation: 1 });
            const clock = new FakeClock();
            const panel = fakePanel();
            const controller = {
                status: () => ({
                    state: "running",
                    channels: {
                        up: [
                            {
                                index: 0,
                                name: "defmt",
                                size: 1024,
                                flags: 0,
                                mode: "skip",
                                format: "defmt",
                                encoding: "utf-8"
                            }
                        ],
                        down: []
                    },
                    buffers: [{ channel: 0, connected: true, ...rawBuf.stats() }]
                }),
                read: (_ch, req) => rawBuf.read(req),
                readDecoded: (_ch, req) => decodedBuf.read(req)
            };
            const service = new RttTerminalService({
                vscode: fakeVscode(),
                clock,
                controller: () => controller,
                panel: () => panel,
                settings: () => ({
                    channels: [{ index: 0, format: "defmt" }],
                    virtualTerminals: true,
                    logEnabled: true,
                    logFile: rawFile,
                    logDirectory: tmp,
                    logRaw: true
                })
            });
            service.onStatus(controller.status());
            rawBuf.append(Buffer.from([0xff, 0x31, 0x05, 0x00]));
            decodedBuf.append(Buffer.from("0.005 [INFO] imu ready\n", "utf8"));
            await clock.advance(60);
            service.dispose();
            const output = panel.messages
                .filter((m) => m.type === "rttOutput")
                .map((m) => m.text)
                .join("");
            assert.strictEqual(output, "0.005 \x1b[32m[INFO]\x1b[0m imu ready\r\n");
            assert.deepStrictEqual(fs.readFileSync(rawFile), Buffer.from([0xff, 0x31, 0x05, 0x00]));
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    await scenario(
        "host echoes drain mid-line firmware bytes, isolate ANSI parser state, and respect echo:false in logs",
        async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-rtt-echo-"));
            const logFile = path.join(dir, "rtt.log");
            const settings = { logFile, logEnabled: true };
            const { service, controller, clock, panel } = makeService({ settings });
            try {
                await service.startCommand();
                const fired = outputOf(panel, 0);
                controller.emit(0, Buffer.from("utf8: ", "utf8"));
                service.writeAgentInput(0, Buffer.from("mode 1 skip\n", "utf8"), { echo: "mode 1 skip" });
                controller.emit(0, Buffer.from("中文 🔥 end\n", "utf8"));
                await clock.advance(50);
                const logAfterUtf8 = fs.readFileSync(logFile, "utf8");
                assert.ok(
                    !logAfterUtf8.includes("utf8: rtt.agentInputEcho"),
                    "host echo must not split a mid-line firmware line"
                );
                assert.ok(
                    logAfterUtf8.includes("utf8: \r\n"),
                    "pending firmware bytes flush onto their own line before echo"
                );
                assert.ok(logAfterUtf8.includes("rtt.agentInputEcho\r\n"), "echo text appears on its own line");
                assert.ok(logAfterUtf8.includes("中文 🔥 end"), "subsequent UTF-8 firmware text stays intact");

                // Mid-CSI firmware bytes must not corrupt the host echo in the ANSI stripper.
                controller.emit(0, Buffer.from("\x1b[31", "utf8"));
                assert.strictEqual(service.sendInput(0, "cmd_ok").ok, true);
                controller.emit(0, Buffer.from("mgreen\n", "utf8"));
                await clock.advance(50);
                const logAfterAnsi = fs.readFileSync(logFile, "utf8");
                assert.ok(logAfterAnsi.includes("> cmd_ok\r\n"), "echo must bypass firmware ANSI parser state");

                // echo: false must not append sensitive input to the log file.
                assert.strictEqual(service.sendInput(0, "top-secret-pin", { echo: false }).ok, true);
                await clock.advance(50);
                assert.ok(!fs.readFileSync(logFile, "utf8").includes("top-secret-pin"));
                assert.ok(!fired().includes("top-secret-pin"));

                // Disabling logFile clears _logPaused and setChannels while pending-host does not fail.
                service._logPaused = true;
                settings.logFile = "";
                settings.logEnabled = false;
                service.settingsChanged();
                assert.strictEqual(service._logPaused, false);
                controller.setState("pending-host");
                let starts = 0;
                controller.start = async () => {
                    starts++;
                };
                service._vscode.ConfigurationTarget = { Workspace: 2, Global: 1 };
                service._vscode.workspace = {
                    getConfiguration: () => ({ get: () => undefined, inspect: () => ({}), update: async () => {} })
                };
                privateRttConfig(service._vscode);
                await service.setChannels([0]);
                assert.strictEqual(starts, 0, "setChannels must not force-restart while pending-host");
            } finally {
                service.dispose();
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    );
    console.log("RTT terminal tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
