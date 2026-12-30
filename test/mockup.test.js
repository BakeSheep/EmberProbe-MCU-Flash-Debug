"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const http = require("http");
const vm = require("vm");
const { render } = require("./helpers/render-webview");
const { FakeClock } = require("./helpers/fake-clock");
const { scenario } = require("./helpers/scenario");
const { getModernWebviewContent } = require("../src/modernView");
const { getRttPanelContent } = require("../src/rttPanelView");
const { STRINGS } = require("../src/i18n");
const liveWatchView = require("../src/liveWatchView");
const mockCsv = require("../mockup/mock-csv");
const mockRtt = require("../mockup/mock-rtt");
const mockMcp = require("../mockup/mock-mcp");
const sidebarData = require("../mockup/mock/sidebar-data");
const liveData = require("../mockup/mock/livewatch-data");
const { createMockServer } = require("../mockup/serve");
const mockup = path.resolve(__dirname, "../mockup");

function hostEnvironment() {
    const listeners = new Set();
    const jobs = new Map();
    const downloads = [];
    const downloadNames = [];
    let now = 1700000000000;
    let nextId = 0;
    const root = {
        EmberProbeSidebarData: sidebarData,
        EmberProbeLiveWatchData: liveData,
        EmberProbeMockCsv: mockCsv,
        EmberProbeFftCsv: require("../src/webview/liveWatch/fftCsv"),
        EmberProbeFftEngine: require("../src/webview/liveWatch/fftEngine"),
        EmberProbeMockHistory: require("../src/services/chartHistoryStore"),
        EmberProbeMockStrings: STRINGS,
        addEventListener: (_type, handler) => listeners.add(handler),
        removeEventListener: (_type, handler) => listeners.delete(handler)
    };
    function schedule(fn, delay = 0, repeat = false) {
        const id = ++nextId;
        jobs.set(id, { fn, at: now + delay, delay, repeat });
        return id;
    }
    const context = vm.createContext({
        window: root,
        TextEncoder,
        TextDecoder,
        Date: class extends Date {
            static now() {
                return now;
            }
        },
        setTimeout: (fn, delay) => schedule(fn, delay),
        clearTimeout: (id) => jobs.delete(id),
        setInterval: (fn, delay) => schedule(fn, delay, true),
        clearInterval: (id) => jobs.delete(id),
        Blob: class {
            constructor(parts) {
                this.text = parts.join("");
            }
        },
        URL: {
            createObjectURL: (blob) => {
                downloads.push(blob.text);
                return "blob:mock-download";
            },
            revokeObjectURL() {}
        },
        document: {
            createElement: () => ({
                click() {
                    downloadNames.push(this.download);
                },
                remove() {}
            }),
            body: { appendChild() {} }
        }
    });
    vm.runInContext(mockRtt.browserSource(), context, { filename: "rtt-formatter.js" });
    vm.runInContext(mockMcp.browserSource(), context, { filename: "mcp-catalog.js" });
    for (const file of [
        "text.js",
        "configuration.js",
        "sampling.js",
        "archive.js",
        "rtt-settings.js",
        "sidebar-host.js",
        "livewatch-host.js",
        "rtt-panel-host.js"
    ])
        vm.runInContext(fs.readFileSync(path.join(mockup, "mock", file), "utf8"), context, { filename: file });
    function frame(onSend) {
        const messages = [];
        return {
            messages,
            contentWindow: {
                postMessage(message) {
                    const copy = structuredClone(message);
                    messages.push(copy);
                    if (onSend) onSend(copy);
                }
            }
        };
    }
    function deliver(target, message, source = target.contentWindow) {
        for (const listener of listeners) listener({ source, data: { __emberprobeMock: true, message } });
    }
    function advance(ms) {
        const end = now + ms;
        let runs = 0;
        while (true) {
            const pending = [...jobs.entries()].filter(([, job]) => job.at <= end).sort((a, b) => a[1].at - b[1].at);
            if (!pending.length) break;
            assert.ok(++runs < 10000, "mock timer loop must be bounded");
            const [id, job] = pending[0];
            now = job.at;
            if (!job.repeat) jobs.delete(id);
            else job.at += job.delay;
            job.fn();
        }
        now = end;
    }
    return { root, frame, deliver, advance, downloads, downloadNames, jobs, time: () => now };
}

function latest(frame, type) {
    return frame.messages.findLast((message) => message.type === type);
}

function testHostsAndRenderer() {
    const env = hostEnvironment();
    const view = render(getModernWebviewContent({ elf: "Demo.elf" }, "zh"));
    const sidebar = env.frame((message) => view.send(message));
    const simulator = sidebarData.createSimulator();
    const notices = [];
    const host = env.root.EmberProbeSidebarHost.create(sidebar, { simulator, notify: (event) => notices.push(event) });
    const live = env.frame();
    const liveHost = env.root.EmberProbeLiveWatchHost.create(live, { simulator, getSidebarWatch: host.getWatchList });
    try {
        env.deliver(sidebar, { type: "initCheck" });
        assert.equal(latest(sidebar, "chipInfoStatus").state, "idle");
        assert.equal(latest(sidebar, "chipInfo"), undefined);
        assert.equal(view.document.querySelector("#chipBody .chip-hero"), null);
        const memory = latest(sidebar, "memoryAnalysis").result;
        for (let i = 0; i < 5; i++) {
            env.advance(1);
            env.deliver(sidebar, { type: "memoryRefresh" });
            assert.deepStrictEqual(latest(sidebar, "memoryAnalysis").result, memory, "the same ELF has stable totals");
        }
        env.deliver(sidebar, { type: "writeVariable", name: "g_target_rpm", value: 1, seq: 1 });
        assert.equal(latest(sidebar, "writeResult").key, "sb.writeNeedSampling", "writes need a sampling session");
        assert.equal(latest(sidebar, "liveSample"), undefined, "no value is known before sampling starts");
        env.deliver(sidebar, { type: "liveToggle" });
        assert.equal(latest(sidebar, "liveStatus").mode, "standalone-pending");
        env.advance(400);
        assert.equal(latest(sidebar, "liveStatus").mode, "standalone-sampling");
        assert.equal(latest(sidebar, "liveStatus").frequencyHz, 20);
        const slider = view.document.querySelector("#writeValues input[type=range]");
        assert.equal(slider.min, "0");
        assert.equal(slider.max, "3000");
        assert.equal(
            view.document.querySelector("#writeValues .write-input").value,
            "1500",
            "write-only items receive initial values"
        );
        const messageIndex = view.messages.length;
        const input = view.document.querySelector("#writeValues .write-input");
        input.value = "2000";
        input.dispatchEvent(new view.window.KeyboardEvent("keydown", { key: "Enter" }));
        for (const message of view.messages.slice(messageIndex)) env.deliver(sidebar, message);
        assert.equal(latest(sidebar, "writeResult").ok, true);
        assert.equal(view.document.querySelector("#writeValues .write-input").value, "2000");
        env.deliver(sidebar, { type: "writeVariable", name: "g_target_rpm", value: -1, seq: 5 });
        assert.equal(latest(sidebar, "writeResult").ok, false);
        env.deliver(sidebar, { type: "writeVariable", name: "g_pid_ki", value: 2, seq: 6 });
        assert.equal(latest(sidebar, "writeResult").ok, false, "writes are bound to the selected write list");

        env.deliver(sidebar, {
            type: "saveSidebarWatch",
            items: [sidebarData.watchItem("g_bus_current"), sidebarData.watchItem("g_imu")]
        });
        env.deliver(live, { type: "importSidebarWatch", items: liveData.watchList() });
        assert.equal(latest(live, "watchList").items.length, 5);
        assert.equal(latest(live, "sidebarImportResult").added, 2);
        env.deliver(live, { type: "importSidebarWatch", items: latest(live, "watchList").items });
        assert.equal(latest(live, "sidebarImportResult").added, 0, "repeated imports are idempotent");
        const list = latest(live, "watchList").items.concat(sidebarData.watchItem("g_target_rpm"));
        env.deliver(live, { type: "start", items: list, frequencyHz: 30 });
        assert.equal(latest(live, "chartValues").samples.find((sample) => sample.name === "g_target_rpm").value, 2000);
        assert.ok(latest(live, "liveCompositeSample").samples.some((sample) => sample.name === "g_imu"));

        env.deliver(sidebar, { type: "readChipInfo" });
        assert.equal(latest(sidebar, "chipInfoStatus").key, "chip.busyLive", "the chip card needs the probe to itself");
        env.deliver(sidebar, { type: "liveToggle" });
        assert.equal(latest(sidebar, "liveStatus").mode, "stopped");
        assert.equal(latest(sidebar, "liveStatus").canRead, false);
        env.deliver(sidebar, { type: "readChipInfo" });
        env.advance(700);
        assert.equal(latest(sidebar, "chipInfo").info.targetState, "running", "a powered board runs");
        assert.equal(latest(sidebar, "chipInfo").info.haltReason, "");
        env.deliver(sidebar, { type: "chipControl", action: "pause" });
        assert.equal(latest(sidebar, "chipInfoStatus").key, "chip.controlling");
        env.advance(500);
        assert.equal(latest(sidebar, "chipInfo").info.targetState, "halted");
        assert.ok(!notices.some((event) => event.action === "targetState"), "this is no debug session");
        env.deliver(sidebar, { type: "peripheralReadRequest", targets: ["GPIOA.MODER"] });
        assert.equal(latest(sidebar, "peripheralError").code, "PERIPHERAL_SAMPLING_REQUIRED");
        host.setTargetState("halted", { notify: false, line: 105 });
        assert.ok(latest(sidebar, "chipInfo").info.haltReason.includes("105"));
        assert.equal(latest(sidebar, "peripheralDebugStatus").mode, "debug-paused");
        const epoch = latest(sidebar, "peripheralDebugStatus").epoch;
        env.deliver(sidebar, { type: "peripheralReadRequest", targets: ["GPIOA.MODER"] });
        assert.equal(latest(sidebar, "peripheralReadResult").session.epoch, epoch);

        env.deliver(sidebar, { type: "liveToggle" });
        env.advance(200);
        assert.ok(latest(sidebar, "liveSample").samples.some((sample) => sample.name === "g_pid_kp"));
        const count = sidebar.messages.length;
        env.deliver(sidebar, { type: "liveToggle" }, {});
        assert.equal(sidebar.messages.length, count, "foreign frames cannot issue host commands");
        view.assertHealthy();
    } finally {
        host.destroy();
        liveHost.destroy();
        view.close();
    }
}

async function testWatchOriginatedWrites() {
    const env = hostEnvironment();
    const view = render(getModernWebviewContent({ elf: "Demo.elf" }, "zh"));
    const sidebar = env.frame((message) => view.send(message));
    const simulator = sidebarData.createSimulator();
    const host = env.root.EmberProbeSidebarHost.create(sidebar, { simulator });
    const at = { at: 0 };
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    try {
        env.deliver(sidebar, { type: "initCheck" });
        pump(env, sidebar, view, at);
        env.deliver(sidebar, { type: "liveToggle" });
        env.advance(400);
        pump(env, sidebar, view, at);
        const status = latest(sidebar, "liveStatus");
        const sampled = latest(sidebar, "liveSample").samples.find((sample) => sample.name === "g_motor_rpm");
        assert.equal(sampled.writeContext, status.writeContext, "sidebar samples carry the write context");
        assert.equal(sampled.address, 0x20000044);
        assert.equal(sampled.type, "u16");
        await settle();
        const row = view.document.querySelector('[data-breakpoint-path="g_motor_rpm"]');
        assert.ok(row, "the watch row offers the variable menu");
        row.dispatchEvent(new view.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        const add = view.document.querySelector(".data-breakpoint-menu .watch-write-action");
        assert.equal(add.disabled, false, "a sampled watch variable can join the write list");
        add.click();
        pump(env, sidebar, view, at);
        const card = view.document.querySelector('#writeValues [data-raw-name="g_motor_rpm"]').closest(".write-row");
        assert.equal(card.classList.contains("gated"), false, "the card binds to the current sample context");
        const input = card.querySelector(".write-input");
        input.value = "2000";
        input.dispatchEvent(new view.window.KeyboardEvent("keydown", { key: "Enter" }));
        pump(env, sidebar, view, at);
        assert.equal(latest(sidebar, "writeResult").ok, true);
        assert.equal(simulator.scalarSamples(["g_motor_rpm"], 1)[0].value, 2000);

        // A typed runtime member is written through its sampled address, like the extension's dynamic writes.
        const motorWatch = view.document.querySelector('.av-watch[data-selection-name="g_motor"]');
        assert.ok(motorWatch, "the variable browser lists the runtime object");
        motorWatch.click();
        pump(env, sidebar, view, at);
        env.advance(100);
        pump(env, sidebar, view, at);
        await settle();
        const member = view.document.querySelector('[data-path="g_motor.speed._M_fp"]');
        assert.ok(member, "the expanded runtime object shows its scalar leaf");
        member.dispatchEvent(new view.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        const addMember = view.document.querySelector(".data-breakpoint-menu .watch-write-action");
        assert.equal(addMember.disabled, false, "the runtime member binds to its sampled address");
        addMember.click();
        pump(env, sidebar, view, at);
        const memberInput = view.document
            .querySelector('#writeValues [data-raw-name="g_motor.speed._M_fp"]')
            .closest(".write-row")
            .querySelector(".write-input");
        memberInput.value = "1234.5";
        memberInput.dispatchEvent(new view.window.KeyboardEvent("keydown", { key: "Enter" }));
        pump(env, sidebar, view, at);
        assert.equal(latest(sidebar, "writeResult").ok, true);
        assert.equal(simulator.compositeSample("g_motor", 1).tree.members[3].members[0].value, 1234.5);
    } finally {
        host.destroy();
        view.close();
    }
}

// Values made inside the hosts' vm context, compared as plain data.
const plain = (value) => JSON.parse(JSON.stringify(value));

// Delivers what a real page posted since the last call to its mock host.
function pump(env, frame, view, from) {
    const start = from.at;
    from.at = view.messages.length;
    for (const message of view.messages.slice(start)) env.deliver(frame, message);
}

function testCompositeImportAndMembers() {
    const env = hostEnvironment();
    const chartView = render(liveWatchView.getLiveWatchContent({ panelId: 1 }, "zh"));
    const sidebarView = render(getModernWebviewContent({ elf: "Demo.elf" }, "zh"));
    const chart = env.frame((message) => chartView.send(message));
    const sidebar = env.frame((message) => sidebarView.send(message));
    chart.contentWindow.EmberProbeRuntime = chartView.window.EmberProbeRuntime;
    const sideAt = { at: 0 };
    const chartAt = { at: 0 };
    const host = env.root.EmberProbeSidebarHost.create(sidebar, {
        notify: (event) => {
            if (event.action === "sampling") chartHost.setSampling(event.phase);
        }
    });
    const chartHost = env.root.EmberProbeLiveWatchHost.create(chart, {
        getSidebarWatch: host.getWatchList,
        requestSampling: (running) => (running ? host.startSampling() : host.stopSampling())
    });
    try {
        env.deliver(sidebar, { type: "initCheck" });
        env.deliver(chart, { type: "ready" });
        pump(env, sidebar, sidebarView, sideAt);
        pump(env, chart, chartView, chartAt);
        chartView.document.getElementById("importSidebar").click();
        pump(env, chart, chartView, chartAt);
        assert.ok(latest(chart, "watchList").items.some((item) => item.name === "g_imu"));
        chartView.document.getElementById("run").click();
        pump(env, chart, chartView, chartAt);
        env.advance(500);
        assert.equal(latest(chart, "liveStatus").mode, "standalone-sampling");
        assert.ok(latest(chart, "chartValues").samples.some((item) => item.name === "g_motor_rpm"));
        assert.ok(latest(chart, "chartHistoryStatus").variables.includes("g_imu.accel[0]"));

        const document = sidebarView.document;
        const afterImport = sidebar.messages.length;
        const search = document.getElementById("varSearch");
        document.querySelector("#liveValues .composite .watch-remove").click();
        search.value = "accel";
        search.dispatchEvent(new sidebarView.window.Event("input", { bubbles: true }));
        document.querySelector('.av-watch[data-selection-name="g_imu.accel[0]"]').click();
        pump(env, sidebar, sidebarView, sideAt);
        env.advance(50);
        assert.ok(latest(sidebar, "liveSample").samples.some((sample) => sample.name === "g_imu.accel[0]"));
        assert.ok(!sidebar.messages.slice(afterImport).some((message) => message.type === "liveCompositeSample"));
        sidebarView.assertHealthy();
        chartView.assertHealthy();
    } finally {
        chartHost.destroy();
        host.destroy();
        sidebarView.close();
        chartView.close();
    }
}

function testRttRawModeAndLog() {
    const env = hostEnvironment();
    const sidebar = env.frame();
    const view = render(getRttPanelContent("zh"));
    const panel = env.frame((message) => view.send(message));
    const files = [];
    const simulator = sidebarData.createSimulator();
    const terminal = env.root.EmberProbeRttPanelHost.create(panel, {
        simulator,
        saveLog: (name, parts) => files.push([name, Buffer.concat(parts.map((part) => Buffer.from(part)))])
    });
    const host = env.root.EmberProbeSidebarHost.create(sidebar, {
        simulator,
        notify: (event) => {
            if (event.action === "rtt") terminal.sync(event);
        }
    });
    const send = (cmd) => env.deliver(sidebar, { type: "executeCommand", cmd: "mcu-vscode." + cmd });
    try {
        const { parse } = env.root.EmberProbeMockRttSettings;
        const settings = parse(
            JSON.stringify({
                "emberprobe.rtt.channels": [0, { index: 1, down: 0, format: "hex" }],
                "emberprobe.rtt.input.mode": "raw",
                "emberprobe.rtt.input.lineEnding": "crlf",
                "emberprobe.rtt.logFile.raw": true,
                "emberprobe.rtt.logFile.maxBytes": 64
            })
        );
        assert.ok(settings);
        assert.equal(parse('{"emberprobe.rtt.channels":[0,{"index":0}]}'), null);
        host.applyRttSettings(settings);
        send("rttSaveLog");
        send("startRtt");
        env.advance(500);
        env.deliver(panel, { type: "ready" });
        const snapshot = latest(panel, "rttPanelSnapshot");
        assert.equal(snapshot.inputMode, "raw");
        assert.match(snapshot.channels[1].text, /74 72 61 63 65/);
        assert.equal(snapshot.channels[1].hasInput, true, "up 1 may use down 0");
        view.document.querySelector('#tabs [data-channel="1"]').click();
        view.window
            .eval("state")
            .channels.get(1)
            .terminal.pane.querySelector(".xterm-helper-textarea")
            .dispatchEvent(
                new view.window.KeyboardEvent("keydown", { key: "v", keyCode: 86, bubbles: true, cancelable: true })
            );
        const keystroke = view.messages.findLast((message) => message.type === "rttSendRaw");
        assert.equal(keystroke.channel, 1);
        env.deliver(panel, keystroke);
        env.deliver(panel, { ...keystroke, data: "ersion\r" });
        env.advance(40);
        assert.match(latest(panel, "rttOutput").text, /gcc 13\.3\.1/);
        env.deliver(panel, { ...keystroke, data: "a".repeat(64) });
        assert.equal(latest(panel, "rttInputProblem").channel, 1);
        send("rttSaveLog");
        assert.ok(files.some(([name, contents]) => name.endsWith(".bin.1") && contents.length === 64));
        assert.match(files.find(([name]) => name.endsWith("-ch1.bin"))[1].toString(), /trace: stream/);
        host.startDebug("attach");
        assert.equal(latest(sidebar, "rttStatus").state, "pending-host");
        env.advance(2200);
        host.setTargetState("halted", { notify: false });
        env.advance(500);
        assert.equal(latest(sidebar, "rttStatus").state, "running");
        view.assertHealthy();
    } finally {
        terminal.destroy();
        host.destroy();
        view.close();
    }
}

async function testRttWithRenderers() {
    const env = hostEnvironment();
    const sidebarView = render(getModernWebviewContent({ elf: "Demo.elf" }, "zh"));
    const panelView = render(getRttPanelContent("zh"));
    const sidebar = env.frame((message) => sidebarView.send(message));
    const panel = env.frame((message) => panelView.send(message));
    const simulator = sidebarData.createSimulator();
    const picks = [];
    const inputs = [];
    const events = [];
    const panelHost = env.root.EmberProbeRttPanelHost.create(panel, {
        simulator,
        translate: env.root.EmberProbeMockText.create(() => false)
    });
    const host = env.root.EmberProbeSidebarHost.create(sidebar, {
        simulator,
        quickPick: (items, settings, done) => picks.push({ items, settings, done }),
        inputBox: (settings, done) => inputs.push({ settings, done }),
        notify(event) {
            events.push(event);
            if (event.action === "rtt") panelHost.sync(event);
        }
    });
    const sidebarAt = { at: 0 };
    const panelAt = { at: 0 };
    const doc = sidebarView.document;
    const panelDoc = panelView.document;
    const lines = async () => {
        const panelState = panelView.window.eval("state");
        const ch = panelState.channels.get(panelState.selected);
        if (!ch) return "";
        await ch.terminal.flush();
        return ch.terminal.getText();
    };
    try {
        env.deliver(sidebar, { type: "initCheck" });
        pump(env, panel, panelView, panelAt);
        assert.equal(latest(panel, "rttPanelSnapshot").channels.length, 0, "the panel starts empty");

        // Before any start the picker lists only the configured channel and says the firmware list is unknown.
        doc.getElementById("rttChannelPick").click();
        pump(env, sidebar, sidebarView, sidebarAt);
        assert.equal(picks.length, 1);
        assert.equal(picks[0].settings.canPickMany, true);
        assert.equal(picks[0].settings.placeHolder, STRINGS.zh["rtt.channelsPlaceholderUnknown"]);
        assert.deepStrictEqual(plain(picks[0].items.map((item) => item.label)), [
            "通道 0",
            STRINGS.zh["rtt.channelOther"]
        ]);
        picks[0].done(undefined);

        doc.getElementById("rttToggle").click();
        pump(env, sidebar, sidebarView, sidebarAt);
        assert.equal(latest(sidebar, "rttStatus").state, "starting");
        env.advance(500);
        const running = latest(sidebar, "rttStatus");
        assert.equal(running.state, "running");
        assert.deepStrictEqual(running.view.selectedChannels, [0]);
        assert.deepStrictEqual(
            running.channels.up.map((channel) => channel.index),
            [0]
        );
        assert.ok(
            events.some((event) => event.action === "rttReveal"),
            "the panel comes forward on start"
        );
        assert.ok((await lines()).includes("EmberProbe Demo"), "the firmware's banner reaches the panel");
        assert.equal(panelDoc.getElementById("tabs").hidden, true, "one channel shows no tabs");
        env.advance(1000);
        assert.match(await lines(), /ctrl: rpm=\d+ target=\d+ temp=/);
        const buffer = latest(sidebar, "rttStatus").buffers[0];
        assert.ok(buffer.receivedBytes > 0 && buffer.rateBytesPerSecond > 0, "the card's counters move");
        assert.ok(doc.querySelector("#rttChannels .rtt-ch-metrics").textContent.includes("48/1024 B"));
        assert.equal(doc.getElementById("noticeRtt").hidden, true, "known occupancy raises no notice");

        // The input box sends a line; the firmware's shell answers it.
        const input = panelDoc.getElementById("input");
        assert.equal(input.disabled, false, "channel 0 has a down buffer");
        input.value = "rpm 1200";
        panelDoc.getElementById("inputRow").dispatchEvent(new panelView.window.Event("submit", { cancelable: true }));
        pump(env, panel, panelView, panelAt);
        assert.equal(latest(panel, "rttSendResult").ok, true);
        assert.ok((await lines()).includes("> rpm 1200"));
        env.advance(40);
        assert.ok((await lines()).includes("target rpm = 1200"));
        assert.equal(simulator.scalarSamples(["g_target_rpm"], 1)[0].value, 1200);
        input.value = "x".repeat(80);
        panelDoc.getElementById("inputRow").dispatchEvent(new panelView.window.Event("submit", { cancelable: true }));
        pump(env, panel, panelView, panelAt);
        assert.equal(latest(panel, "rttSendResult").ok, false);
        assert.ok(panelDoc.getElementById("inputError").textContent.includes("63"), "a line must fit the down buffer");

        // Now the firmware's channels are known; picking both restarts RTT with two terminals.
        doc.getElementById("rttChannelPick").click();
        pump(env, sidebar, sidebarView, sidebarAt);
        const pick = picks[1];
        assert.equal(pick.settings.placeHolder, STRINGS.zh["rtt.channelsPlaceholder"]);
        assert.deepStrictEqual(
            plain(pick.items.map((item) => [item.label, item.description || "", item.detail || "", !!item.picked])),
            [
                ["通道 0", "Terminal", "缓冲区 1024 B", true],
                ["通道 1", "Trace", "缓冲区 4096 B", false],
                [STRINGS.zh["rtt.channelOther"], "", "", false]
            ]
        );
        pick.done(pick.items.slice(0, 2));
        assert.equal(latest(sidebar, "rttStatus").state, "starting", "a running attachment restarts");
        assert.equal(doc.getElementById("rttChannelPick").textContent, "通道 0, 1");
        env.advance(500);
        assert.deepStrictEqual(
            latest(sidebar, "rttStatus").channels.up.map((channel) => channel.name),
            ["Terminal", "Trace"]
        );
        assert.equal(panelDoc.getElementById("tabs").hidden, false);
        assert.equal(panelDoc.querySelectorAll("#tabs .tab").length, 2);
        assert.ok((await lines()).includes(STRINGS.zh["rtt.termStopped"]), "the restart is visible in the transcript");

        // Typed channel numbers come from an input box; an empty set is refused with the extension's notice.
        doc.getElementById("rttChannelPick").click();
        pump(env, sidebar, sidebarView, sidebarAt);
        picks[2].done([picks[2].items.at(-1)]);
        assert.equal(inputs.length, 1);
        assert.equal(inputs[0].settings.validate("1, x"), STRINGS.zh["rtt.channelOtherInvalid"]);
        inputs[0].done("0, 5");
        assert.deepStrictEqual(latest(sidebar, "rttStatus").view.selectedChannels, [0, 5]);
        doc.getElementById("rttChannelPick").click();
        pump(env, sidebar, sidebarView, sidebarAt);
        const notListed = picks[3].items.find((item) => item.index === 5);
        assert.equal(notListed.description, STRINGS.zh["rtt.channelNotListed"]);
        picks[3].done([]);
        assert.equal(latest(sidebar, "notice").notice.key, "rtt.channelsNone");
        env.advance(500);

        // The log button names the file it writes in its tooltip, and the next click stops saving.
        doc.getElementById("rttSaveLog").click();
        pump(env, sidebar, sidebarView, sidebarAt);
        const log = latest(sidebar, "rttStatus").view.log;
        assert.equal(log.enabled, true);
        assert.match(log.file, /\/rtt-\d{8}-\d{6}\.log$/);
        assert.ok(doc.getElementById("rttSaveLog").title.includes(log.file));
        assert.equal(doc.getElementById("rttSaveLog").getAttribute("aria-pressed"), "true");
        doc.getElementById("rttSaveLog").click();
        pump(env, sidebar, sidebarView, sidebarAt);
        assert.equal(latest(sidebar, "rttStatus").view.log.file, "");
        assert.equal(doc.getElementById("rttSaveLog").title, STRINGS.zh["rtt.saveLogTitle"]);

        // Timestamps prefix each firmware line with the host time.
        doc.getElementById("rttTimestamps").click();
        pump(env, sidebar, sidebarView, sidebarAt);
        env.advance(1000);
        assert.match(await lines(), /\[\d\d:\d\d:\d\d\.\d{3}\] \[I\] ctrl:/);

        // A halted target prints nothing.
        host.startDebug("attach");
        env.advance(2200);
        host.setTargetState("halted", { notify: false, line: 90 });
        const halted = await lines();
        env.advance(3000);
        assert.equal(await lines(), halted);
        host.setTargetState("running", { notify: false, ended: true });

        // Stop marks each channel; a reload gets the scrollback back, a clear does not.
        doc.getElementById("rttToggle").click();
        pump(env, sidebar, sidebarView, sidebarAt);
        assert.equal(latest(sidebar, "rttStatus").state, "stopped");
        assert.equal(
            latest(panel, "rttPanelStatus").channels.every((channel) => !channel.active),
            true
        );
        panelHost.reload();
        env.deliver(panel, { type: "ready" });
        const snapshot = latest(panel, "rttPanelSnapshot");
        assert.ok(snapshot.channels.find((channel) => channel.index === 0).text.includes("target rpm = 1200"));
        assert.deepStrictEqual(snapshot.history[0], ["rpm 1200"], "a refused line is not remembered");
        env.deliver(panel, { type: "rttClear", channel: 0 });
        env.deliver(panel, { type: "ready" });
        assert.equal(latest(panel, "rttPanelSnapshot").channels.find((channel) => channel.index === 0).text, "");
        sidebarView.assertHealthy();
        panelView.assertHealthy();
    } finally {
        host.destroy();
        panelHost.destroy();
        sidebarView.close();
        panelView.close();
    }
}

async function testDataBreakpointsWithRenderer() {
    const env = hostEnvironment();
    const view = render(getModernWebviewContent({ elf: "Demo.elf" }, "zh"));
    const sidebar = env.frame((message) => view.send(message));
    const inputs = [];
    const events = [];
    let host = null;
    host = env.root.EmberProbeSidebarHost.create(sidebar, {
        simulator: sidebarData.createSimulator(),
        inputBox: (settings, done) => inputs.push({ settings, done }),
        notify(event) {
            events.push(event);
            if (event.action === "pauseDebug") host.setTargetState("halted", { notify: false, line: 95 });
        }
    });
    const at = { at: 0 };
    const doc = view.document;
    const request = (body) => {
        const status = latest(sidebar, "sidebarDataBreakpoints");
        env.deliver(sidebar, {
            type: "sidebarDataBreakpoint",
            sessionId: status.sessionId,
            epoch: status.epoch,
            generation: latest(sidebar, "sidebarDataBreakpoints").generation,
            requestId: 1000 + sidebar.messages.length,
            ...body
        });
        return sidebar.messages.at(-1);
    };
    const menuButton = (label) =>
        [...doc.querySelectorAll(".data-breakpoint-menu button")].find((button) => button.textContent.includes(label));
    // Rows are decorated by the page's MutationObserver, which runs after the render.
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const openMenu = async (name) => {
        await settle();
        const row = doc.querySelector(`[data-breakpoint-path="${name}"]`);
        assert.ok(row, `${name} is decorated for data breakpoints`);
        row.dispatchEvent(new view.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        pump(env, sidebar, view, at);
    };
    try {
        env.deliver(sidebar, { type: "initCheck" });
        pump(env, sidebar, view, at);
        await openMenu("g_motor_rpm");
        assert.ok(
            doc.querySelector('[role="menu"]').textContent.includes(STRINGS.zh["sb.dataNoSession"]),
            "outside a debug session the menu explains data breakpoint availability"
        );
        doc.dispatchEvent(new view.window.KeyboardEvent("keydown", { key: "Escape" }));

        host.startDebug("reset");
        env.advance(2200);
        host.setTargetState("running", { notify: false });
        pump(env, sidebar, view, at);
        assert.equal(latest(sidebar, "sidebarDataBreakpoints").available, true);
        assert.equal(latest(sidebar, "sidebarDataBreakpoints").paused, false);

        // A running target offers only the pause; pausing reopens the menu with the storage resolved.
        await openMenu("g_motor_rpm");
        menuButton(STRINGS.zh["sb.dataPause"]).click();
        pump(env, sidebar, view, at);
        pump(env, sidebar, view, at);
        assert.ok(events.some((event) => event.action === "pauseDebug"));
        assert.equal(latest(sidebar, "sidebarDataBreakpoints").paused, true);
        assert.equal(doc.querySelector(".data-breakpoint-head-meta").textContent, "0x20000044 · 2 字节");
        menuButton(STRINGS.zh["sb.dataWrite"]).click();
        pump(env, sidebar, view, at);
        const mark = doc.querySelector('[data-breakpoint-path="g_motor_rpm"] > .data-breakpoint-mark');
        assert.ok(mark, "the watch row shows the armed watchpoint");
        assert.ok(mark.title.includes(STRINGS.zh["sb.dataWrite"]));
        assert.equal(events.findLast((event) => event.action === "dataBreakpoints").entries.length, 1);

        // Members resolve through the layout; display-only rows cannot be watched.
        request({ action: "info", name: "g_imu.temp" });
        assert.equal(latest(sidebar, "sidebarDataBreakpoints").info.address, "0x20000118");
        request({ action: "info", name: "g_imu.accel[2]" });
        assert.equal(latest(sidebar, "sidebarDataBreakpoints").info.address, "0x20000108");
        request({ action: "info", name: "g_active_sensor" });
        assert.equal(latest(sidebar, "sidebarDataBreakpoints").info.dataId, null);
        request({ action: "info", name: "g_imu" });
        assert.equal(latest(sidebar, "sidebarDataBreakpoints").info.dataId, null, "a struct has no single width");

        // Four comparators: the fifth enabled watchpoint is reported as not set.
        for (const name of ["g_sensor_temp", "g_bus_voltage", "g_error_count", "g_loop_time_us"]) {
            request({ action: "info", name });
            const info = latest(sidebar, "sidebarDataBreakpoints").info;
            request({ action: "add", name, dataId: info.dataId, accessType: "readWrite" });
        }
        let entries = latest(sidebar, "sidebarDataBreakpoints").entries;
        assert.equal(entries.length, 5);
        assert.equal(entries[4].verified, false);
        assert.equal(entries[4].message, STRINGS.zh["debug.dataBreakpointHardware"]);
        request({ action: "enable", id: entries[1].id, enabled: false });
        entries = latest(sidebar, "sidebarDataBreakpoints").entries;
        assert.equal(entries[4].verified, true, "disabling one frees a comparator");

        // The condition comes from VS Code's input box.
        request({ action: "condition", id: entries[0].id, condition: "" });
        assert.equal(inputs.length, 1);
        assert.equal(inputs[0].settings.prompt, STRINGS.zh["sb.dataConditionPrompt"]);
        inputs[0].done("g_motor_rpm > 2500");
        assert.equal(latest(sidebar, "sidebarDataBreakpoints").entries[0].condition, "g_motor_rpm > 2500");
        request({ action: "remove", id: entries[4].id });
        assert.equal(latest(sidebar, "sidebarDataBreakpoints").entries.length, 4);

        // A request from an earlier stop is stale.
        const before = latest(sidebar, "sidebarDataBreakpoints");
        host.setTargetState("halted", { notify: false, line: 96, step: true });
        env.deliver(sidebar, {
            type: "sidebarDataBreakpoint",
            action: "remove",
            id: entries[0].id,
            sessionId: before.sessionId,
            epoch: before.epoch,
            generation: before.generation,
            requestId: 9999
        });
        assert.equal(latest(sidebar, "sidebarDataBreakpointError").message, STRINGS.zh["sb.dataStale"]);

        // Running into an armed watchpoint stops the target; removing the watch row removes its watchpoints.
        host.setTargetState("running", { notify: false });
        env.advance(700);
        const hit = events.findLast((event) => event.action === "dataBreakpointHit");
        assert.equal(hit.name, "g_bus_voltage", "a false condition skips the first watchpoint");
        assert.equal(hit.accessType, "readWrite");
        host.setTargetState("halted", { notify: false, line: 97 });
        env.deliver(sidebar, {
            type: "saveSidebarWatch",
            items: ["g_sensor_temp", "g_bus_voltage", "g_imu"].map((name) => sidebarData.watchItem(name))
        });
        assert.ok(!latest(sidebar, "sidebarDataBreakpoints").entries.some((entry) => entry.name === "g_motor_rpm"));
        assert.equal(latest(sidebar, "sidebarDataBreakpoints").entries.length, 3, "other rows keep theirs");

        host.setTargetState("running", { notify: false, ended: true });
        assert.equal(latest(sidebar, "sidebarDataBreakpoints").available, false);
        assert.equal(events.findLast((event) => event.action === "dataBreakpoints").entries.length, 0);
        view.assertHealthy();
    } finally {
        host.destroy();
        view.close();
    }
}

let cachedShellBundle = null;
function shellBundle() {
    if (cachedShellBundle) return cachedShellBundle;
    const assets = {
        "fft-engine.js": ["fftKernel", "fftEngine", "fftAnalysis", "fftCsv"]
            .map((name) => fs.readFileSync(path.join(mockup, "../src/webview/liveWatch/" + name + ".js"), "utf8"))
            .join("\n"),
        "csv.js": mockCsv.browserSource(),
        "rtt-formatter.js": mockRtt.browserSource(),
        "mcp-catalog.js": mockMcp.browserSource()
    };
    const scripts = [];
    const markup = fs
        .readFileSync(path.join(mockup, "shell/index.html"), "utf8")
        .replace(/src="(?:sidebar|livewatch|rtt-panel)\.(?:zh|en)\.html"/g, 'src="about:blank"')
        .replace(/<script src="([^"]+)"><\/script>/g, (_match, name) => {
            if (name === "i18n.js") return "";
            const directory = name.startsWith("shell") ? "shell" : "mock";
            const file =
                name === "chart-history.js"
                    ? path.join(mockup, "../src/services/chartHistoryStore.js")
                    : path.join(mockup, directory, name);
            const source =
                name === "chart-history.js"
                    ? "(function(root){" +
                      fs.readFileSync(file, "utf8").replace("module.exports =", "root.EmberProbeMockHistory =") +
                      "})(window);"
                    : assets[name] || fs.readFileSync(file, "utf8");
            scripts.push(new vm.Script(source, { filename: file }));
            return "";
        });
    cachedShellBundle = { markup, scripts };
    return cachedShellBundle;
}

function renderShell(options = {}) {
    const { markup, scripts } = shellBundle();
    return render(
        markup,
        {},
        {
            ...options,
            extraScripts: scripts,
            beforeParse(window) {
                window.EmberProbeMockStrings = STRINGS;
                if (options.beforeParse) options.beforeParse(window);
            }
        }
    );
}

async function testShell() {
    // The shell simulates multi-second debug starts with page timers; drive them virtually.
    const clock = new FakeClock();
    const view = renderShell({
        beforeParse(window) {
            window.setTimeout = (fn, ms, ...args) => clock.schedule(() => fn(...args), ms || 0);
            window.clearTimeout = clock.cancel;
        }
    });
    const doc = view.document;
    function hostMessage(frameId, message) {
        view.window.dispatchEvent(
            new view.window.MessageEvent("message", {
                source: doc.getElementById(frameId).contentWindow,
                data: { __emberprobeMock: true, message }
            })
        );
    }
    try {
        assert.ok(doc.querySelector('[data-view="explorer"] .codicon-files'));
        assert.ok(doc.querySelector('[data-view="search"] .codicon-search-large'));
        assert.ok(doc.querySelector('[data-view="debug"] .codicon-debug-alt'));
        assert.ok(doc.querySelector('[data-view="debug"] .codicon-activate-breakpoints'));
        assert.ok(doc.querySelector('[data-view="extensions"] .codicon-clear-all'));
        assert.ok(doc.querySelector(".panel-actions .codicon-screen-full"));
        assert.ok(doc.querySelector(".tab .tab-close .codicon-close-small"));
        assert.ok(doc.querySelector("#commandCenter .codicon-search"));
        assert.equal(doc.getElementById("sidebar-resizer").parentElement.id, "workbench-body");
        assert.equal(doc.getElementById("panel-resizer").parentElement.id, "main-column");
        assert.ok(doc.querySelector("#problemStatus .codicon-error"));
        assert.ok(doc.querySelector(".status-left #debugSessionStatus .codicon-debug-alt-small"));
        assert.ok(doc.querySelector("#debug-toolbar .codicon-debug-step-over"));
        assert.ok(doc.querySelector('[data-tab="livewatch"].active'));
        assert.equal(doc.getElementById("panel").classList.contains("collapsed"), false);
        assert.equal(doc.getElementById("workbench").classList.contains("nosidebar"), false);
        assert.equal(doc.getElementById("workbench").classList.contains("nopanel"), false);
        assert.ok(doc.getElementById("debug-toolbar").classList.contains("hidden"));
        assert.equal(doc.getElementById("navigateBack").disabled, true);
        const initialFrame = doc.getElementById("livewatchFrame").contentWindow;
        doc.querySelector('[data-tab="main.c"]').click();
        doc.getElementById("navigateBack").click();
        assert.ok(doc.querySelector('[data-tab="livewatch"].active'));
        assert.equal(doc.getElementById("livewatchFrame").contentWindow, initialFrame);
        doc.getElementById("navigateForward").click();
        assert.ok(doc.querySelector('[data-tab="main.c"].active'));
        doc.getElementById("toggleSidebar").click();
        assert.equal(doc.getElementById("workbench").classList.contains("nosidebar"), true);
        assert.ok(doc.querySelector("#toggleSidebar .codicon-layout-sidebar-left-off"));
        doc.getElementById("toggleSidebar").click();
        assert.equal(doc.getElementById("workbench").classList.contains("nosidebar"), false);
        assert.ok(doc.querySelector("#toggleSidebar .codicon-layout-sidebar-left"));
        doc.getElementById("togglePanel").click();
        assert.equal(doc.getElementById("workbench").classList.contains("nopanel"), true);
        assert.ok(doc.querySelector("#togglePanel .codicon-layout-panel-off"));
        doc.getElementById("togglePanel").click();
        assert.equal(doc.getElementById("workbench").classList.contains("nopanel"), false);
        assert.ok(doc.querySelector("#togglePanel .codicon-layout-panel"));
        assert.ok(doc.querySelector("#toggleSecondarySidebar .codicon-layout-sidebar-right-off"));
        doc.getElementById("toggleSecondarySidebar").click();
        assert.equal(doc.getElementById("auxiliarybar").hidden, false);
        assert.ok(doc.querySelector("#toggleSecondarySidebar .codicon-layout-sidebar-right"));
        doc.getElementById("toggleSecondarySidebar").click();
        assert.equal(doc.getElementById("auxiliarybar").hidden, true);
        assert.ok(doc.querySelector("#toggleSecondarySidebar .codicon-layout-sidebar-right-off"));
        const frames = [doc.getElementById("sidebarFrame"), doc.getElementById("livewatchFrame")];
        const windows = frames.map((frame) => frame.contentWindow);
        const themeMessages = [[], []];
        frames.forEach((frame, index) => {
            frame.contentWindow.postMessage = (message) => themeMessages[index].push(message);
        });
        assert.equal(doc.documentElement.dataset.mockTheme, "light");
        assert.ok(doc.body.classList.contains("vscode-light"));
        doc.getElementById("manageButton").click();
        assert.equal(doc.getElementById("theme-menu").hidden, false);
        doc.getElementById("themeDark").click();
        assert.equal(doc.documentElement.dataset.mockTheme, "dark");
        assert.ok(doc.body.classList.contains("vscode-dark"));
        assert.equal(doc.getElementById("themeDark").getAttribute("aria-checked"), "true");
        assert.equal(doc.getElementById("theme-menu").hidden, true);
        for (let i = 0; i < frames.length; i++) {
            assert.equal(frames[i].contentWindow, windows[i], "theme changes preserve both hosts and frames");
            assert.equal(themeMessages[i].at(-1).theme, "dark");
        }
        doc.getElementById("themeLight").click();
        assert.equal(doc.documentElement.dataset.mockTheme, "light");
        assert.ok(doc.body.classList.contains("vscode-light"));
        doc.getElementById("debugStartButton").click();
        assert.ok(doc.getElementById("debug-toolbar").classList.contains("hidden"));
        assert.equal(doc.getElementById("debugStartButton").disabled, true);
        await clock.advance(2600);
        assert.equal(doc.querySelector(".code-line.active-line").textContent.trim(), "HAL_Init();");
        assert.ok(doc.getElementById("debugSessionName").textContent.includes("EmberProbe"));
        doc.getElementById("dbgContinue").click();
        await clock.advance(500);
        assert.equal(
            doc.querySelector(".code-line.active-line"),
            null,
            "continue runs freely without preset breakpoints"
        );
        assert.ok(doc.getElementById("dbgContinue").querySelector(".codicon-debug-pause"));
        assert.equal(doc.getElementById("dbgStepOver").disabled, true);
        assert.equal(doc.querySelector(".current-arrow"), null);
        doc.getElementById("dbgContinue").click();
        assert.equal(doc.getElementById("dbgContinue").disabled, true, "pause shows in-flight disable");
        await clock.advance(300);
        assert.equal(doc.getElementById("dbgContinue").disabled, false);
        assert.equal(doc.getElementById("dbgStepOver").disabled, false);
        assert.equal(doc.querySelector(".tab.active").dataset.tab, "tasks.c");
        assert.match(doc.querySelector(".code-line.active-line").textContent, /prvCheckTasksWaitingTermination/);
        doc.getElementById("dbgStepInto").click();
        assert.equal(doc.querySelector(".code-line.active-line"), null, "step clears active highlight while running");
        assert.equal(doc.getElementById("dbgStepOver").disabled, true);
        await clock.advance(260);
        assert.match(doc.querySelector(".code-line.active-line").textContent, /BaseType_t deleted/);
        assert.match(doc.getElementById("debugCallStack").textContent, /prvCheckTasksWaitingTermination\(\)/);
        doc.getElementById("dbgStepOut").click();
        assert.equal(doc.getElementById("dbgStepOut").disabled, true);
        await clock.advance(260);
        assert.match(doc.querySelector(".code-line.active-line").textContent, /if \(listCURRENT_LIST_LENGTH/);
        doc.querySelector('[data-tab="main.c"]').click();
        doc.querySelector('.gutter-line[data-line="103"]').click();
        doc.getElementById("dbgContinue").click();
        await clock.advance(450);
        assert.equal(doc.querySelector(".code-line.active-line").dataset.line, "103", "continue hits user breakpoint");
        assert.equal(doc.getElementById("debugStartButton").disabled, false);
        const activeGlyph = doc.querySelector(".gutter-line.active .glyph-margin");
        assert.ok(activeGlyph.querySelector(".codicon-debug-stackframe"));
        assert.ok(activeGlyph.querySelector(".breakpoint.codicon-debug-stackframe-dot"));
        doc.getElementById("dbgStepInto").click();
        await clock.advance(260);
        assert.equal(doc.querySelector(".tab.active").dataset.tab, "pid.c", "step into crosses into pid.c");
        assert.match(doc.querySelector(".code-line.active-line").textContent, /float error = setpoint - measured/);
        doc.getElementById("dbgStepOut").click();
        await clock.advance(260);
        assert.equal(doc.querySelector(".tab.active").dataset.tab, "main.c", "step out returns to ControlTask");
        assert.ok(Number(doc.querySelector(".code-line.active-line").dataset.line) > 103);
        doc.getElementById("dbgRestart").click();
        await clock.advance(350);
        assert.equal(doc.querySelector(".code-line.active-line").textContent.trim(), "HAL_Init();");
        doc.querySelector('[data-tab="FreeRTOSConfig.h"]').click();
        assert.ok(doc.getElementById("code").textContent.includes("configUSE_PREEMPTION"));
        assert.ok(!doc.getElementById("code").textContent.includes("pid_update"));
        assert.deepEqual(
            Array.from(doc.getElementById("breadcrumbs").querySelectorAll(".crumb"), (node) => node.textContent),
            ["EmberProbeDemo", "Core", "Inc", "FreeRTOSConfig.h"]
        );
        assert.equal(doc.getElementById("breadcrumbs").querySelectorAll(".codicon-chevron-right").length, 3);
        assert.equal(doc.querySelector(".code-line.active-line"), null);
        doc.querySelector('.gutter-line[data-line="4"]').click();
        assert.ok(doc.querySelector('.gutter-line[data-line="4"] .breakpoint'));
        assert.ok(doc.getElementById("debugBreakpoints").textContent.includes("FreeRTOSConfig.h:4"));
        doc.querySelector('[data-tab="main.c"]').click();
        assert.equal(
            doc.querySelector('.gutter-line[data-line="4"] .breakpoint'),
            null,
            "breakpoints are file-specific"
        );
        doc.querySelector('.gutter-line[data-line="103"]').click();
        assert.equal(doc.querySelector('.gutter-line[data-line="103"] .breakpoint'), null);
        doc.querySelector('.gutter-line[data-line="103"]').click();
        assert.ok(doc.querySelector('.gutter-line[data-line="103"] .breakpoint'));
        for (const id of ["sidebarFrame", "livewatchFrame"]) {
            const frame = doc.getElementById(id);
            const contentWindow = frame.contentWindow;
            hostMessage(id, { type: "setLang", lang: "en" });
            assert.equal(frame.contentWindow, contentWindow, "language changes keep the frame alive");
            assert.equal(frame.getAttribute("src"), "about:blank");
        }
        hostMessage("sidebarFrame", { type: "executeCommand", cmd: "mcu-vscode.openLiveWatch" });
        assert.ok(doc.querySelector('[data-tab="livewatch-2"].active'));
        assert.ok(doc.querySelector('[data-pane="livewatch-2"].active #livewatchFrame-2'));
        doc.querySelector('[data-close="livewatch-2"]').click();
        assert.ok(doc.getElementById("livewatchFrame"), "closing a chart preserves the original frame");
        while (doc.querySelector("[data-close]")) doc.querySelector("[data-close]").click();
        assert.equal(doc.querySelector(".editor-pane.active"), null, "closing all tabs leaves an empty editor");
        assert.equal(
            doc.getElementById("debug-toolbar").classList.contains("hidden"),
            false,
            "closing all tabs keeps the debug toolbar visible while debugging"
        );
        doc.getElementById("dbgStop").click();
        assert.equal(doc.getElementById("dbgStop").disabled, true, "stop waits briefly for teardown");
        assert.equal(doc.getElementById("debug-toolbar").classList.contains("hidden"), false);
        await clock.advance(400);
        assert.equal(doc.getElementById("debug-toolbar").classList.contains("hidden"), true);
        doc.getElementById("debugStartButton").click();
        doc.getElementById("debugStartButton").click();
        assert.equal(doc.querySelector(".editor-pane.active"), null, "waiting leaves the current editor unchanged");
        doc.dispatchEvent(new view.window.KeyboardEvent("keydown", { key: "F5", shiftKey: true, bubbles: true }));
        await clock.advance(2300);
        assert.equal(doc.querySelector(".editor-pane.active"), null, "cancellation preserves the current editor");
        doc.getElementById("debugStartButton").click();
        await clock.advance(2600);
        assert.ok(doc.querySelector('[data-tab="main.c"].active'));
        view.assertHealthy();
    } finally {
        view.close();
    }
}

async function testServer() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-mockup-"));
    const root = path.join(directory, "dist");
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(directory, "dist-secret"));
    fs.writeFileSync(path.join(root, "index.html"), "mock page");
    fs.writeFileSync(path.join(directory, "dist-secret/secret.txt"), "private");
    const server = createMockServer(root);
    try {
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        });
        function request(url) {
            return new Promise((resolve, reject) => {
                http.get({ host: "127.0.0.1", port: server.address().port, path: url }, (response) => {
                    let body = "";
                    response.setEncoding("utf8");
                    response.on("data", (chunk) => {
                        body += chunk;
                    });
                    response.on("end", () => resolve({ status: response.statusCode, body }));
                    response.on("error", reject);
                }).on("error", reject);
            });
        }
        for (const url of ["/%", "/%E0%A4%A", "/%00"]) assert.equal((await request(url)).status, 400);
        for (const url of ["/../dist-secret/secret.txt", "/..%2foutside.txt", "/missing.js"])
            assert.equal((await request(url)).status, 404);
        assert.deepStrictEqual(
            await request("/?cache=1"),
            { status: 200, body: "mock page" },
            "server survives invalid requests"
        );
    } finally {
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

(async () => {
    await scenario("Mock FFT uses latest samples, limits curves and validates viewport requests", () => {
        const env = hostEnvironment();
        const frame = env.frame();
        const host = env.root.EmberProbeLiveWatchHost.create(frame, {});
        try {
            env.deliver(frame, { type: "start", items: [sidebarData.watchItem("g_motor_rpm")], frequencyHz: 30 });
            env.advance(1200);
            const request = {
                type: "chartFft",
                historyRevision: 0,
                requestId: 1,
                names: ["g_motor_rpm", ...Array.from({ length: 8 }, (_, i) => "other" + i)],
                options: { sourceMode: "latest" }
            };
            env.deliver(frame, request);
            const result = latest(frame, "chartFftResult");
            assert.equal(result.series[0].status, "ok");
            assert.equal(result.droppedSeriesCount, 1);
            assert(result.seriesLimitReached);
            const snapshot = env.root.EmberProbeFftCsv.snapshot(
                result.series,
                "g_motor_rpm",
                { peakHoldMode: "off", yMode: "db" },
                { displayName: (name) => name, getGain: () => 1 }
            );
            env.deliver(frame, {
                type: "exportCsv",
                spectrum: { ...snapshot, parameters: false },
                fileName: "fft.csv"
            });
            assert.equal(env.downloadNames.at(-1), "fft.csv");
            assert(env.downloads.at(-1).startsWith("\uFEFFFrequency_Hz,g_motor_rpm_dB\r\n"));
            env.deliver(frame, { ...request, names: 42 });
            assert.equal(latest(frame, "chartFftResult").series.length, 0);
            env.deliver(frame, { ...request, options: { sourceMode: "viewport" }, range: { min: -10, max: -1 } });
            assert.equal(latest(frame, "chartFftResult").series[0].status, "noData");
            for (const options of [{ sourceMode: "viewport" }, { fftSize: 99 }]) {
                env.deliver(frame, { ...request, requestId: 2, options });
                assert(latest(frame, "chartFftResult").error);
            }
        } finally {
            host.destroy();
        }
    });
    scenario("website language and theme parameters are optional and validated", () => {
        for (const [query, lang, theme] of [
            ["", "zh-CN", "light"],
            ["?lang=en&theme=light", "en", "light"],
            ["?lang=invalid&theme=invalid", "zh-CN", "light"],
            ["?theme=dark", "zh-CN", "dark"]
        ]) {
            const view = renderShell({ url: "https://example.test/" + query });
            try {
                assert.equal(view.document.documentElement.lang, lang);
                assert.equal(view.document.documentElement.dataset.mockTheme, theme);
                if (lang === "en") {
                    assert.ok(view.document.getElementById("sidebarFrame").src.endsWith("sidebar.en.html"));
                    assert.ok(view.document.getElementById("livewatchFrame").src.endsWith("livewatch.en.html"));
                }
                assert.equal(view.window.localStorage.getItem("emberprobe.mock.theme"), null);
                view.assertHealthy();
            } finally {
                view.close();
            }
        }
    });
    testHostsAndRenderer();
    testCompositeImportAndMembers();
    await testWatchOriginatedWrites();
    await testRttWithRenderers();
    testRttRawModeAndLog();
    await testDataBreakpointsWithRenderer();
    await testShell();
    await testServer();
    console.log("Mockup regressions passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
