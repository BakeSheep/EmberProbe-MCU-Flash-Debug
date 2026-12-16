"use strict";
const assert = require("assert");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");
const { ManagedOpenOcdSession } = require("../src/liveWatch");
const { compileReadBatches } = require("../src/liveWatchReadPlan");
const { MultiRatePlan } = require("../src/services/multiRatePlan");
const { writableRamSectionRanges } = require("../src/services/liveWatchService");
const { SamplingSession } = require("../src/samplingSession");
const { loadModule } = require("./helpers/load-module");
const { loadProvider } = require("./helpers/load-provider");
const { FakeOpenOcdServer } = require("./helpers/fake-openocd-server");
const { FakeClock } = require("./helpers/fake-clock");
const item = (name, address = 0x20000000, size = 4) => ({ name, address, size });
const ranges = [{ start: 0x20000000, end: 0x20010000 }];

function startupFixture(mode, branch) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => {
        child.exitCode = 0;
        child.emit("close", 0);
    };
    const sockets = [],
        commands = [],
        scheduled = [];
    let release;
    const connect = async () => {
        const socket = new EventEmitter();
        socket.destroyed = false;
        socket.setNoDelay = () => {};
        socket.destroy = () => {
            socket.destroyed = true;
            socket.emit("close");
        };
        socket.write = (command, callback) => {
            commands.push(command);
            callback?.();
            const marker = command.match(/EP_(?:NOECHO|SYNC)_[a-f0-9]+/)?.[0];
            if (command.includes("catch {emberprobe_read_scatter version}")) {
                queueMicrotask(() => socket.emit("data", Buffer.from("EP_OK:0\x1a")));
                return;
            }
            if (!marker) return;
            const reply = () => {
                if (branch === "closed") return socket.destroy();
                if (branch === "error") return socket.emit("error", new Error("detection transport error"));
                if (branch === "timeout") return;
                if (branch === "echoed" && marker.includes("NOECHO")) child.stderr.write(marker + "\n");
                const mismatch = branch === "mismatch" || (branch === "sync-mismatch" && marker.includes("SYNC"));
                socket.emit("data", Buffer.from((mismatch ? "wrong" : marker) + "\x1a"));
                if (marker.includes("SYNC") && branch !== "no-sync") {
                    child.stdout.write(marker.slice(0, 9));
                    child.stdout.write(marker.slice(9) + "\n");
                }
            };
            if (branch === "held" && marker.includes("NOECHO")) release = reply;
            else queueMicrotask(reply);
        };
        sockets.push(socket);
        return socket;
    };
    const scripts = require("../src/openocdScripts");
    // Only process creation and path lookup are replaced.
    const server = loadModule("src/openocdProcess.js", {
        child_process: { spawn: () => child },
        "./openocdScripts": {
            ...scripts,
            resolveOpenOcdLaunch: () => ({ executable: "fake", probePath: "jlink.cfg", targetPath: "stm32f4x.cfg" })
        }
    });
    const live = loadModule("src/liveWatch.js", { "./openocdProcess": server });
    const errors = [];
    const clock = new FakeClock();
    const session = new live.ManagedOpenOcdSession(
        { executable: "fake", probe: "jlink.cfg", target: "stm32f4x.cfg", port: 16666, gdbPort: 13333, mode, clock },
        { onError: (message) => errors.push(message) }
    );
    session._connectWithRetry = connect;
    session._waitForTclListening = async () => {};
    session._scheduleNext = (delay) => scheduled.push(delay);
    return { session, child, commands, sockets, scheduled, errors, clock, release: () => release() };
}

(async () => {
    for (const mode of ["standalone", "debug"]) {
        for (const branch of [
            "verified",
            "mismatch",
            "sync-mismatch",
            "no-sync",
            "echoed",
            "closed",
            "error",
            "timeout"
        ]) {
            const fixture = startupFixture(mode, branch);
            const { session, child, clock } = fixture;
            const starting = session.start();
            if (branch === "no-sync" || branch === "timeout") await clock.advance(600);
            await starting;
            assert.strictEqual(
                session.tcl.noEchoResponses,
                branch === "verified" || (branch === "no-sync" && mode === "standalone"),
                `${mode}/${branch}`
            );
            assert.strictEqual(session.stopped, false, "detection must never fail startup");
            assert.strictEqual(session.server.logTail.length, 0, "capability markers stay out of diagnostics");
            assert.strictEqual(session.tcl.queue.length, 0);
            if (["mismatch", "sync-mismatch", "closed", "error", "timeout"].includes(branch)) {
                assert.strictEqual(fixture.sockets.length, 2, "discard the ambiguous response stream");
            }
            child.stderr.write("EP_OK:Error: WriteFile Polling failed\n");
            assert.strictEqual(session.server.logTail.length, 0);
            assert.strictEqual(session._pollFailureCount, 0);
            assert.strictEqual(fixture.errors.length, 0);
            // A GDB client disconnecting on Windows is logged with OpenOCD's "Error: " prefix; it is not a fault.
            const socketReset = "Error: Error on socket 'GDB': WSAGetLastError==10054, message: connection reset";
            child.stderr.write(`${socketReset}\n`);
            assert.strictEqual(fixture.errors.length, 0);
            child.stderr.write("EP_ERR:read failed\nError: real failure\n");
            assert.deepStrictEqual(session.server.logTail, [socketReset, "EP_ERR:read failed", "Error: real failure"]);
            assert.ok(fixture.errors.length);
            await session.stop(100);
        }
        const fixture = startupFixture(mode, "held");
        const starting = fixture.session.start();
        await new Promise((resolve) => setImmediate(resolve));
        assert.strictEqual(fixture.scheduled.length, 0, "sampling waits for detection");
        let checked;
        fixture.session.tcl.send = async (command) => {
            checked = command;
            return "EP_OK:42";
        };
        const command = fixture.session.tcl.sendChecked("expr 42");
        await fixture.session._sampleTick();
        assert.strictEqual(checked, undefined, "checked commands also wait for detection");
        fixture.release();
        await starting;
        assert.strictEqual(await command, "42");
        assert.ok(checked.endsWith("return -code exit $_ep_out"));
        assert.strictEqual(fixture.scheduled.length, mode === "standalone" ? 1 : 0);
        await fixture.session.stop(100);

        const session = new ManagedOpenOcdSession({ mode }, {});
        for (const noEcho of [false, true]) {
            session.tcl.noEchoResponses = noEcho;
            let wrapped;
            session.tcl._sendSilent = async () => "file";
            session.tcl.send = async (command) => {
                wrapped = command;
                return "EP_OK:42";
            };
            assert.strictEqual(await session.tcl.sendChecked("expr 42"), mode === "debug" && !noEcho ? "file" : "42");
            if (wrapped) {
                assert.ok(wrapped.includes("catch {expr 42} _ep_msg"));
                assert.strictEqual(wrapped.endsWith("return -code exit $_ep_out"), noEcho);
                session.tcl.send = async () => "EP_ERR:bad command";
                await assert.rejects(session.tcl.sendChecked("bad"), { code: "OPENOCD_TCL_ERROR" });
                session.tcl.send = async () => "bad protocol";
                await assert.rejects(session.tcl.sendChecked("bad"), { code: "OPENOCD_TCL_PROTOCOL_ERROR" });
            }
        }
    }

    const pair = [item("a"), item("b", 0x20000024)];
    assert.strictEqual(compileReadBatches(pair, ranges)[0][0].byteCount, 40);
    assert.strictEqual(compileReadBatches(pair).flat().length, 2);
    assert.strictEqual(compileReadBatches([pair[0], item("b", 0x20000025)], ranges).flat().length, 1);
    assert.strictEqual(
        compileReadBatches(pair, [
            { start: 0x20000000, end: 0x20000020 },
            { start: 0x20000020, end: 0x20000100 }
        ]).flat().length,
        2
    );
    assert.strictEqual(compileReadBatches(pair, [{ start: 0x20000004, end: 0x20000100 }]).flat().length, 2);
    const fullBudget = [item("a", 0x20000000, 2048), item("b", 0x20000804, 2048)];
    assert.strictEqual(compileReadBatches(fullBudget, ranges, true).flat().length, 4);
    assert.strictEqual(compileReadBatches(fullBudget, ranges, true).flat()[0].group.vars.length, 1);
    assert.strictEqual(compileReadBatches(pair, ranges, true, 4088).flat().length, 2);
    const many = [
        item("head", 0x20000000, 1024),
        item("tail", 0x20000404, 1024),
        ...Array.from({ length: 30 }, (_, index) => item(`v${index}`, 0x20002000 + index * 256))
    ];
    assert.strictEqual(compileReadBatches(many, ranges, true).flat().length, 32);
    assert.strictEqual(
        compileReadBatches(many, ranges, true).flat()[0].group.vars.length,
        1,
        "splitting a merged span must not exceed the command budget"
    );
    const split = compileReadBatches([item("a", 0x20000000, 1024), item("b", 0x20000404, 1024)], ranges);
    assert.deepStrictEqual(
        split.map((batch) => batch.reduce((n, unit) => n + unit.byteCount, 0)),
        [1024, 1024, 4]
    );
    for (const mode of ["standalone", "debug"]) {
        const session = new ManagedOpenOcdSession({ mode }, {});
        session.setSamplingPlan({ graphItems: pair, ramSectionRanges: ranges });
        const fake = new FakeOpenOcdServer();
        fake.seed(
            ranges[0].start,
            Array.from({ length: 40 }, (_, index) => index)
        );
        session.tcl.sendChecked = async (command) => fake._execute(command).response;
        await session._readItems(session.watch, 0);
        assert.strictEqual(session._memoryReadBytes, 40, "throughput counts actual gap bytes");
        assert.strictEqual(fake.commands.length, 1, "small gaps use one read_memory call");
        session._batchUnsupported = true;
        const merged = session._getReadBatches(session.watch);
        assert.strictEqual(session._getReadBatches(session.watch), merged, "reuse compiled plan");
        session._readMemoryBytes = async (start, count) =>
            Array.from({ length: count }, (_, index) => (start + index) & 255);
        const result = await session._readItems(session.watch, 0);
        session.setSamplingPlan({ graphItems: pair });
        assert.notStrictEqual(session._getReadBatches(session.watch), merged, "ranges invalidate the cache");
        assert.deepStrictEqual(
            (await session._readItems(session.watch, 0)).samples.map(({ name, bytes }) => ({ name, bytes })),
            result.samples.map(({ name, bytes }) => ({ name, bytes }))
        );
        assert.deepStrictEqual(
            result.samples.map((sample) => sample.bytes),
            [
                [0, 1, 2, 3],
                [36, 37, 38, 39]
            ]
        );
        session.setWatch(pair, [
            null,
            { start: -1, end: 4 },
            { start: "0", end: 4 },
            { start: 0, end: 2 ** 32 + 1 },
            { start: 1.5, end: 4 },
            { start: 4, end: 4 },
            ...ranges
        ]);
        assert.deepStrictEqual(session.ramSectionRanges, ranges);
        session.setWatch(pair, Array(5000).fill(ranges[0]));
        assert.strictEqual(session.ramSectionRanges.length, 4096);
    }
    const sections = [
        { flags: 3, addr: ranges[0].start, size: 65536 },
        { flags: 2, addr: 0x08000000, size: 4096 }
    ];
    assert.deepStrictEqual(
        writableRamSectionRanges(sections).map(({ start, end }) => ({ start, end })),
        ranges
    );
    const provider = Object.create(loadProvider({}).prototype);
    provider.readElfSymbols = () => ({ memory: { sections } });
    provider._sampling.consumerTypes = () => ({
        graphs: new Map([["g", new Map([["a", "u32"]])]]),
        sidebar: new Map([["b", "u32"]])
    });
    provider._sampling.intervalMs = 10;
    for (const mode of ["standalone", "debug"]) {
        const session = new ManagedOpenOcdSession({ mode }, {});
        provider._sampling.applySamplingPlan(session, pair);
        assert.deepStrictEqual(session.ramSectionRanges, ranges);
    }
    let forwarded;
    SamplingSession.prototype.setWatch.call(
        {
            mode: "standalone",
            notify: (_method, args) => {
                forwarded = args;
            }
        },
        pair,
        ranges
    );
    assert.deepStrictEqual(forwarded, [pair, ranges]);
    provider._sampling.applySamplingPlan(
        {
            setWatch: (items, deliveredRanges) => {
                forwarded = deliveredRanges;
            }
        },
        pair
    );
    assert.strictEqual(forwarded.length, 1);

    const standalone = new ManagedOpenOcdSession({ intervalMs: 10 }, {});
    standalone._recentDurations = [...Array(28).fill(5), ...Array(4).fill(40)];
    standalone._consecutiveSuccesses = 4;
    standalone._evaluateAdaptiveSchedule();
    assert.strictEqual(
        standalone.effectiveIntervalMs,
        (28 * 5 + 4 * 40) / 32 / 0.85,
        "spikes affect mean duty, not p95 duty"
    );
    assert.strictEqual(standalone.stats().p95DurationMs, 40);
    standalone._recentDurations = [7, 7, 7, 7];
    standalone._setClockInterval(10, true);
    assert.strictEqual(standalone.effectiveIntervalMs, 10);
    standalone._setClockInterval(5, true);
    assert.strictEqual(standalone.effectiveIntervalMs, 7 / 0.85);
    standalone.effectiveIntervalMs = 100;
    standalone._consecutiveSuccesses = 32;
    standalone._lastBackoffOrErrorAt = 0;
    standalone._recentDurations = [...Array(28).fill(5), ...Array(4).fill(80)];
    standalone._evaluateAdaptiveSchedule(10000);
    assert.strictEqual(standalone.effectiveIntervalMs, 100, "a single assessment does not move the rate");
    standalone._evaluateAdaptiveSchedule(10500);
    assert.strictEqual(
        standalone.effectiveIntervalMs,
        (28 * 5 + 3 * 80) / 31 / 0.85,
        "recover to the trimmed mean interval"
    );
    const debug = new ManagedOpenOcdSession({ mode: "debug" }, {});
    debug._recentDurations = [...Array(28).fill(5), ...Array(4).fill(40)];
    debug._setClockInterval(10);
    assert.strictEqual(debug.effectiveIntervalMs, 100, "debug retains p95 / 0.4");

    const plan = new MultiRatePlan({ graphItems: [item("g")], sidebarItems: [item("s")], graphIntervalMs: 20 });
    plan.due(0.25, 20);
    plan.due(21.25, 20);
    assert.strictEqual(plan.nextGraph, 40.25);
    const piggy = plan.due(41.25, 20);
    assert.deepStrictEqual(piggy.sidebarNames, ["s"]);
    assert.strictEqual(plan.nextSidebar, 100.25);
    plan.due(61.25, 20);
    assert.strictEqual(plan.nextGraph, 80.25, "late wake-ups do not accumulate drift");
    const fresh = new MultiRatePlan({ graphItems: [item("g")], sidebarItems: [item("s")], graphIntervalMs: 20 });
    for (const now of [0.25, 21.25]) {
        const due = fresh.due(now, 20);
        fresh.deliver(
            due.items.map((entry) => ({ name: entry.name, bytes: [1], t: now })),
            now,
            due
        );
    }
    assert.deepStrictEqual(
        fresh.due(41.25, 20).items.map((entry) => entry.name),
        ["g", "s"],
        "an early sidebar tick re-reads sidebar-only items instead of reusing a 41 ms old value"
    );
    plan.due(200.5, 20);
    assert.strictEqual(plan.nextGraph, 220.5);
    assert.strictEqual(plan.nextSidebar, 250.5, "long stalls resync");
    const warming = new MultiRatePlan({ graphItems: [item("g")], sidebarItems: [item("s")], graphIntervalMs: 20 });
    const capture = (now, interval) => {
        const due = warming.due(now, interval);
        warming.deliver(
            due.items.map((entry) => ({ name: entry.name, bytes: [1] })),
            now,
            due
        );
    };
    for (const now of [100.5, 200.5]) capture(now, 100);
    warming.retime(100, 20);
    assert.strictEqual(warming.nextGraph, 220.5, "calibration replaces the outstanding slow graph period");
    assert.strictEqual(warming.nextSidebar, 250.5, "sidebar uses its own period floor when retiming");
    capture(220.5, 20);
    capture(240.5, 20);
    assert.strictEqual(warming.stats().graphHz, 3000 / 140, "the rolling rate includes both sides of calibration");
    for (const interval of [5, 33, 200, 10000]) {
        const plan = new MultiRatePlan({
            graphItems: [item("g")],
            sidebarItems: [item("s")],
            graphIntervalMs: interval
        });
        const ticks = [];
        for (let now = 0.5; now < 10000; now += 1) {
            const due = plan.due(now, Math.min(interval, 50));
            if (due.sidebarNames.length) ticks.push(now);
        }
        assert.ok(ticks.length >= 199 && ticks.length <= 201, `20 Hz sidebar at graph interval ${interval}`);
        assert.ok(
            ticks.slice(1).every((time, index) => time - ticks[index] <= 67),
            "sidebar never starves"
        );
    }
    console.log("Sampling no-echo, RAM gap and scheduler tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
