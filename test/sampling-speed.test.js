"use strict";

const assert = require("assert");
const path = require("path");
const { EventEmitter } = require("events");
const { scenario, withConnection } = require("./helpers/scenario");
const { FakeOpenOcdServer } = require("./helpers/fake-openocd-server");
const { FakeClock } = require("./helpers/fake-clock");
const { loadModule } = require("./helpers/load-module");
const { loadProvider } = require("./helpers/load-provider");
const { withView } = require("./helpers/render-webview");
const openocdProcess = require("../src/openocdProcess");
const { ManagedOpenOcdSession } = loadModule("src/liveWatch.js", {
    "./openocdProcess": {
        ...openocdProcess,
        managedServerLaunch: () => ({ executable: "fake", cwd: ".", args: [] })
    }
});
const { SamplingSession } = require("../src/samplingSession");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { ProbeConnectionService } = require("../src/services/probeConnectionService");
const { RttController } = require("../src/services/rttController");
const { SamplingCoordinator } = require("../src/services/samplingCoordinator");
const { CACHE_KEYS } = require("../src/cacheKeys");
const { writeConnectionIdentity } = require("../src/writeAuthorization");
const { getLiveWatchContent } = require("../src/liveWatchView");

const RAM_BASE = 0x20000000;
const RAM_RANGES = [{ start: RAM_BASE, end: RAM_BASE + 0x10000 }];
const WATCH_ITEM = [{ name: "g_val", address: RAM_BASE + 0x100, size: 4, type: "u32" }];

async function createTunedSession({
    probe = "cmsis-dap.cfg",
    initialKhz = 1000,
    scatterVersion = "1",
    watch = WATCH_ITEM,
    ramRanges = RAM_RANGES,
    unlimited = true,
    speedMap = null,
    speedReadBehavior = null,
    cpuidAdvanceMs = null,
    startupLogs = [],
    options = {},
    handlers = {}
} = {}) {
    const fake = new FakeOpenOcdServer();
    fake.adapterSpeedKhz = initialKhz;
    fake.scatterVersion = scatterVersion;
    fake.speedMap = speedMap;
    fake.seed(RAM_BASE, new Array(1024).fill(0x5a));
    await fake.start();

    let monoMs = 100;
    const fakeClock = new FakeClock();
    const errors = [];
    const disconnects = [];
    const clock = {
        now: () => fakeClock.now(),
        monotonicMs: () => monoMs,
        sampleNow: () => fakeClock.now() + 0.5,
        schedule: (fn, ms) => fakeClock.schedule(fn, ms),
        cancel: (id) => fakeClock.cancel(id),
        ...options.clock
    };

    let session;
    fake.onSpeedLog = (line) => session._fakeServerLog?.(line);
    fake.speedReadBehavior = (actualKhz, requestedKhz, command) => {
        const res = speedReadBehavior ? speedReadBehavior(actualKhz, requestedKhz, command) : null;
        const isBareCpuid = /^(?:ocd_)?read_memory 0xe000ed00 32 1$/i.test(command);
        const isEligibilityCpuid = isBareCpuid && !session?._speedTuner?._baselineInfo;
        if (isBareCpuid && typeof cpuidAdvanceMs === "function")
            monoMs += cpuidAdvanceMs(actualKhz, requestedKhz, command);
        else if (isBareCpuid && typeof cpuidAdvanceMs === "number") monoMs += cpuidAdvanceMs;
        else if (isBareCpuid && res?.cpuidAdvanceMs != null) monoMs += res.cpuidAdvanceMs;
        else if (isEligibilityCpuid) monoMs += res?.advanceMs != null ? Math.min(res.advanceMs, 0.5) : 0.5;
        else if (res?.advanceMs) monoMs += res.advanceMs;
        else monoMs += Math.max(0.2, 2000 / Math.max(100, actualKhz));
        if (res?.timeout) {
            setImmediate(() => {
                monoMs += 600;
                void fakeClock.advance(600);
            });
        }
        return res;
    };

    session = new ManagedOpenOcdSession(
        {
            executable: "fake-openocd",
            probe,
            target: "stm32f4x.cfg",
            port: fake.port,
            intervalMs: 100,
            adaptiveAdapterSpeed: "sampling",
            ...options,
            clock
        },
        {
            onError: (message) => {
                errors.push(message);
                handlers.onError?.(message);
            },
            onDisconnect: (error) => {
                disconnects.push(error);
                handlers.onDisconnect?.(error);
            },
            ...handlers
        }
    );

    session.server.start = (_launch, callbacks) => {
        session._fakeServerLog = callbacks.onLine;
        session.server.listening = true;
        for (const line of startupLogs) callbacks.onLine(line);
    };
    session.server.terminate = async () => true;
    session.server.waitForExit = async () => true;
    session._waitForTclListening = async () => {};
    session._scheduleNext = () => {};
    session.tcl.detectNoEcho = async () => {
        session.tcl.noEchoResponses = true;
        return true;
    };

    if (watch.length) {
        session.setSamplingPlan({
            graphItems: watch,
            ramSectionRanges: ramRanges,
            graphIntervalMs: session.targetIntervalMs,
            unlimited
        });
    }

    return {
        fake,
        session,
        fakeClock,
        errors,
        disconnects,
        getMonoMs: () => monoMs,
        addMonoMs: (delta) => {
            monoMs += delta;
        },
        close: async () => {
            await session.stop(50);
            await fake.stop();
        }
    };
}

(async () => {
    await scenario("CMSIS-DAP speed limits follow the negotiated transport", () => {
        const {
            detectCmsisDapBackendFromLog,
            resolveSamplingSpeedLadder
        } = require("../src/hardware/probeSpeedPolicy");
        const probe = "cmsis-dap.cfg";
        const bulk = [2000, 4000, 8000, 12000];
        const hid = [2000, 4000];
        for (const [options, observed, expected] of [
            [{}, "v2", bulk],
            [{}, "hid", hid],
            [{ adapterBackend: "hid" }, "v2", hid],
            [{ profile: { family: "cmsis-dap", backend: "hid" } }, "v2", hid],
            [{ adapterBackend: "usb_bulk" }, "hid", bulk],
            [{ profile: { family: "cmsis-dap", backend: "usb_bulk" } }, "hid", bulk],
            [{ backendKind: "tcp" }, "hid", []],
            [{ profile: { kind: "tcp" } }, "v2", []]
        ]) {
            assert.deepStrictEqual(resolveSamplingSpeedLadder({ probe, ...options }, observed), expected);
        }
        let backend = null;
        for (const [line, expected] of [
            ["Using CMSIS-DAPv2 interface 0 with wrong class 255", null],
            ["Using CMSIS-DAPv2 interface", "v2"],
            ["Warn : could not claim interface", "v2"],
            ["Error: could not claim interface", null],
            ["CMSIS-DAP: Interface Initialised (SWD)", "hid"]
        ]) {
            backend = detectCmsisDapBackendFromLog(line, backend);
            assert.strictEqual(backend, expected, line);
        }
    });

    scenario("Manual clock bounds and RAM benchmark guards", () => {
        const speed = require("../src/samplingSpeed");
        const limits = { minClockKhz: 200, maxClockKhz: 800, clockStepKhz: 50 };
        for (const [input, rounded, valid] of [
            [0, 400, false],
            [100, 200, false],
            [227, 250, false],
            [800, 800, true],
            [900, 800, false],
            ["400", 400, false]
        ]) {
            assert.strictEqual(speed.clampManualSamplingSpeedKhz(input, 400, limits), rounded);
            assert.strictEqual(speed.isValidManualSamplingSpeedKhz(input, limits), valid);
        }
        assert.strictEqual(speed.parseAdapterSpeedKhz("adapter speed: 0 kHz"), 0);
        assert.strictEqual(speed.parseAdapterSpeedKhz(null), 0);
        assert.strictEqual(speed.median([0, -1, NaN]), null);
        assert.strictEqual(speed.midpointCandidateKhz(1000, 2000), 0);
        const skip = [
            null,
            { ...WATCH_ITEM[0], runtimeLayout: {} },
            { address: -1, size: 4 },
            { address: RAM_BASE, size: 0 }
        ];
        assert.strictEqual(speed.selectBenchmarkRamBlock(skip, RAM_RANGES), null);
        const block = (bytes) =>
            speed.selectBenchmarkRamBlock(
                [{ address: RAM_BASE + 6, size: 2 }],
                [{ start: RAM_BASE + 2, end: RAM_BASE + bytes }]
            );
        assert.strictEqual(block(64), null);
        const ramBlock = block(70);
        assert.deepStrictEqual(ramBlock, { address: RAM_BASE + 4, words: 16 });
        const expectedCpuid = 0x410fc241;
        const plan = { readCmd: "read_memory", ramBlock, expectedCpuid };
        const words = Array(16).fill("0x1").join(" ");
        for (const mode of ["ram-scatter", "ram-batch", "ram-single"]) {
            const scatterReads = mode === "ram-scatter";
            const batchUnsupported = mode === "ram-single";
            const probe = speed.buildBenchmarkPlan({ ...plan, scatterReads, batchUnsupported });
            assert.strictEqual(probe.mode, mode);
            const cpu = scatterReads ? "41c20f41" : "0x410fc241";
            const data = scatterReads ? "ab".repeat(64) : words;
            const check = (payload, end = cpu) => {
                const lines = [cpu, payload, end];
                return speed.verifyBenchmarkReply(probe, batchUnsupported ? lines : [lines.join("\n")]);
            };
            assert.ok(check(data), mode);
            assert.ok(!check(data, "00000000"), mode);
            assert.ok(!check("00"), mode);
            assert.ok(!speed.verifyBenchmarkReply(probe, []), mode);
        }
    });

    await scenario("J-Link stderr clamp stops at hardware ceiling and restores exact OpenOCD clock", async () => {
        for (const [initialKhz, ceiling, workload] of [
            [2000, 12000, 20000],
            [1000, 6000, 12000]
        ]) {
            await withConnection(
                createTunedSession({
                    probe: "jlink.cfg",
                    initialKhz,
                    speedMap: (khz) =>
                        khz > ceiling
                            ? {
                                  actualKhz: ceiling,
                                  reportedKhz: khz,
                                  logLine: `Info : Reduced speed from ${khz} kHz to ${ceiling} kHz (maximum).`
                              }
                            : { actualKhz: khz },
                    speedReadBehavior: (actual) => ({ advanceMs: workload / actual })
                }),
                async ({ session, fake }) => {
                    await session.start();
                    const stats = session.stats();
                    assert.strictEqual(stats.adapterSpeedKhz, ceiling);
                    assert.strictEqual(stats.adaptiveSpeed.reason, "driver_clamped");
                    assert.strictEqual(fake.adapterSpeedKhz, ceiling);
                    assert.strictEqual(fake._reportedSpeedKhz, ceiling);
                }
            );
        }
    });

    await scenario(
        "capped sampling keeps the first clock that fits its read budget and retunes when the cap changes",
        async () => {
            await withConnection(
                createTunedSession({
                    probe: "jlink.cfg",
                    initialKhz: 2000,
                    unlimited: false,
                    options: { intervalMs: 5 },
                    speedReadBehavior: (actual) => ({ advanceMs: actual <= 2000 ? 4.4 : actual <= 4000 ? 4.2 : 2 })
                }),
                async (f) => {
                    await f.session.start();
                    const checkClock = (khz, reason, testedSteps) => {
                        const stats = f.session.stats();
                        assert.strictEqual(stats.adapterSpeedKhz, khz);
                        assert.strictEqual(f.fake.adapterSpeedKhz, khz);
                        assert.strictEqual(stats.adaptiveSpeed.reason, reason);
                        assert.deepStrictEqual(
                            stats.adaptiveSpeed.testedSteps.map((step) => step.requestedKhz),
                            testedSteps
                        );
                    };
                    checkClock(4000, "target_reached", [4000]);
                    assert.ok(!f.fake.commands.includes("adapter speed 8000"));

                    const plan = { graphItems: WATCH_ITEM, ramSectionRanges: RAM_RANGES, graphIntervalMs: 5 };
                    f.session.setSamplingPlan({ ...plan, unlimited: true });
                    await f.session._sampleTick();
                    checkClock(8000, "plateau", [4000, 8000, 12000, 15000]);

                    f.session.setSamplingPlan({ ...plan, unlimited: false });
                    await f.session._sampleTick();
                    checkClock(4000, "target_reached", [4000]);

                    f.session.setIntervalMs(10);
                    await f.session._sampleTick();
                    checkClock(2000, "target_reached", []);
                    const clockChanges = () => f.fake.commands.filter((cmd) => cmd.startsWith("adapter speed ")).length;
                    const changes = clockChanges();
                    await f.session._sampleTick();
                    assert.strictEqual(clockChanges(), changes);
                }
            );
        }
    );

    await scenario(
        "capped clock tuning measures the waveform and keeps its cadence on sidebar-only edits",
        async () => {
            const f = await createTunedSession({
                initialKhz: 2000,
                unlimited: false,
                options: { intervalMs: 5 },
                speedReadBehavior: (_speed, _request, command) => ({
                    advanceMs: command.includes("0x20002000") ? 12 : 1.5
                })
            });
            const plan = { graphItems: WATCH_ITEM, ramSectionRanges: RAM_RANGES, graphIntervalMs: 5 };
            try {
                f.session.setSamplingPlan({ ...plan, sidebarItems: [{ name: "side", address: 0x20002000, size: 64 }] });
                await f.session.start();
                assert.strictEqual(f.session.stats().adapterSpeedKhz, 2000);
                assert.strictEqual(f.session.effectiveIntervalMs, 5);
                assert.ok(
                    !f.fake.commands.some((cmd) => cmd.includes("0x20002000")),
                    "startup benchmarks exclude sidebar reads"
                );
                await f.session._sampleTick();
                f.addMonoMs(3.5);
                await f.session._sampleTick();
                assert.strictEqual(f.session.stats().actualHz, 200);

                const graph = f.session.primarySamplingItems;
                const nextGraph = f.session.ratePlan.nextGraph;
                const ticks = f.session.ratePlan.graphTicks;
                const commands = f.fake.commands.length;
                f.session.setSamplingPlan({
                    ...plan,
                    sidebarItems: [{ name: "other", address: 0x20002400, size: 64 }]
                });
                assert.strictEqual(f.session.primarySamplingItems, graph);
                assert.strictEqual(f.session.ratePlan.nextGraph, nextGraph);
                assert.strictEqual(f.session.ratePlan.graphTicks, ticks);
                f.addMonoMs(3.5);
                await f.session._sampleTick();
                assert.strictEqual(f.session.stats().actualHz, 200);
                assert.ok(!f.fake.commands.slice(commands).some((cmd) => /adapter speed|0xe000ed00/.test(cmd)));
            } finally {
                await f.close();
            }
        }
    );

    await scenario(
        "J-Link refines midpoint on instability while CMSIS-DAP preserves headroom without midpoint",
        async () => {
            await withConnection(
                createTunedSession({
                    probe: "jlink.cfg",
                    initialKhz: 2000,
                    speedReadBehavior: (actual) => ({
                        advanceMs: 24000 / actual,
                        corruptCpuid: actual > 10000
                    })
                }),
                async (f) => {
                    await f.session.start();
                    const st = f.session.stats();
                    assert.strictEqual(st.adapterSpeedKhz, 10000);
                    assert.strictEqual(st.adaptiveSpeed.state, "tuned");
                    assert.strictEqual(f.fake.adapterSpeedKhz, 10000);
                }
            );

            await withConnection(
                createTunedSession({
                    probe: "jlink.cfg",
                    initialKhz: 2000,
                    speedMap: (khz) => (khz >= 12000 ? { reject: true } : { actualKhz: khz }),
                    speedReadBehavior: (actual) => ({ advanceMs: 24000 / actual })
                }),
                async (rejected) => {
                    await rejected.session.start();
                    const st = rejected.session.stats();
                    assert.strictEqual(st.adapterSpeedKhz, 10000);
                    assert.strictEqual(st.adaptiveSpeed.state, "tuned");
                    assert.strictEqual(rejected.fake.adapterSpeedKhz, 10000);
                }
            );

            await withConnection(
                createTunedSession({
                    probe: "cmsis-dap.cfg",
                    initialKhz: 2000,
                    speedReadBehavior: (actual) => ({
                        advanceMs: 24000 / actual,
                        corruptCpuid: actual > 10000
                    })
                }),
                async (dapMargin) => {
                    await dapMargin.session.start();
                    const st = dapMargin.session.stats();
                    assert.strictEqual(st.adapterSpeedKhz, 8000);
                    assert.strictEqual(st.adaptiveSpeed.reason, "stability_limit");
                    assert.ok(
                        !st.adaptiveSpeed.testedSteps.some((step) => step.requestedKhz === 10000),
                        "CMSIS-DAP must not probe midpoint near the failing frequency"
                    );
                }
            );

            await withConnection(
                createTunedSession({
                    probe: "cmsis-dap.cfg",
                    initialKhz: 2000,
                    speedReadBehavior: (actual) => ({
                        advanceMs: 24000 / actual,
                        fail: actual > 8000
                    })
                }),
                async (bothFail) => {
                    await bothFail.session.start();
                    const st = bothFail.session.stats();
                    assert.strictEqual(st.adapterSpeedKhz, 8000);
                    assert.strictEqual(st.adaptiveSpeed.reason, "stability_limit");
                }
            );
        }
    );

    await scenario(
        "eligibility checks respect explicit configs, debug mode, disabled flag, target/transport and deferred examine",
        async () => {
            for (const [opts, reason, expectedSpeed] of [
                [{ samplingAdapterSpeedKhz: 4000 }, "explicit_config", 4000],
                [{ adapterSpeedKhz: 1500 }, "explicit_config", 1500],
                [{ mode: "debug", gdbPort: 13333 }, "debug_mode", null],
                [{ adaptiveAdapterSpeed: false }, "disabled", null],
                [{ adaptiveAdapterSpeed: undefined }, "disabled", null]
            ]) {
                await withConnection(createTunedSession({ options: opts }), async (f) => {
                    await f.session.start();
                    const st = f.session.stats();
                    assert.strictEqual(st.adaptiveSpeed.state, "disabled");
                    assert.strictEqual(st.adaptiveSpeed.reason, reason);
                    assert.strictEqual(st.adapterSpeedKhz, expectedSpeed);
                    assert.ok(!f.fake.commands.some((c) => c.startsWith("adapter speed")));
                    assert.ok(!f.fake.commands.some((c) => /target current|0xe000ed00/i.test(c)));
                });
            }

            for (const [targetType, transport] of [
                ["riscv", "jtag"],
                ["cortex_a", "swd"],
                ["cortex_m", "jtag"]
            ]) {
                const f = await createTunedSession();
                f.fake.targetType = targetType;
                f.fake.transport = transport;
                try {
                    await f.session.start();
                    assert.strictEqual(f.session.stats().adaptiveSpeed.state, "ineligible");
                    assert.strictEqual(f.session.stats().adaptiveSpeed.reason, "unsupported_target_or_transport");
                    assert.ok(!f.fake.commands.some((command) => /0xe000ed00|adapter speed/i.test(command)));
                } finally {
                    await f.close();
                }
            }

            let failSample = true;
            const deferred = await createTunedSession({
                initialKhz: 1000,
                speedReadBehavior: (_actual, _requested, command) => ({
                    fail: failSample && /0x20000/i.test(command)
                })
            });
            deferred.fake.targetNotExamined = true;
            try {
                await deferred.session.start();
                assert.strictEqual(deferred.session.stats().adaptiveSpeed.state, "pending");
                assert.strictEqual(deferred.session._speedTuner.shouldRecheckAfterFirstCycle(), true);
                const countEligibility = () =>
                    deferred.fake.commands.filter((command) => command.startsWith("set _ep_t")).length;
                for (let i = 0; i < 3; i++) await deferred.session._sampleTick();
                assert.strictEqual(countEligibility(), 1, "failed sample cycles do not re-probe eligibility");
                deferred.fake.targetNotExamined = false;
                failSample = false;
                await deferred.session._sampleTick();
                assert.strictEqual(deferred.session.stats().adaptiveSpeed.state, "tuned");
                assert.ok(deferred.session.stats().adapterSpeedKhz > 1000);
                assert.strictEqual(countEligibility(), 2, "the first good cycle rechecks eligibility once");
            } finally {
                await deferred.close();
            }
        }
    );

    await scenario(
        "pure CPUID fallback works across scatter, batch, single and failed baseline RAM paths",
        async () => {
            for (const [scatterVersion, rejectBatchCommand, expectedPrefix] of [
                ["1", false, "emberprobe_read_scatter {0xe000ed00"],
                [null, false, "join [list [read_memory 0xe000ed00"],
                [null, true, "read_memory 0xe000ed00 32 1"]
            ]) {
                const f = await createTunedSession({
                    scatterVersion,
                    ramRanges: [],
                    speedReadBehavior: (actual) => ({ advanceMs: 12000 / actual })
                });
                f.fake.rejectBatchCommand = rejectBatchCommand;
                try {
                    await f.session.start();
                    assert.strictEqual(f.session.stats().adaptiveSpeed.state, "tuned");
                    assert.ok(f.fake.commands.some((cmd) => cmd.startsWith(expectedPrefix)));
                } finally {
                    await f.close();
                }
            }

            await withConnection(
                createTunedSession({
                    scatterVersion: "1",
                    ramRanges: RAM_RANGES,
                    speedReadBehavior: (actual, _req, cmd) => ({
                        advanceMs: 12000 / actual,
                        fail: cmd.includes("0x20000")
                    })
                }),
                async (ramFail) => {
                    await ramFail.session.start();
                    assert.strictEqual(ramFail.session.stats().adaptiveSpeed.state, "tuned");
                    assert.ok(
                        ramFail.fake.commands.some((c) =>
                            c.startsWith("emberprobe_read_scatter {0xe000ed00 32 1} {0xe000ed00")
                        )
                    );
                }
            );
        }
    );

    await scenario("time budget cap stops climbing and locks best verified clock", async () => {
        await withConnection(
            createTunedSession({
                probe: "cmsis-dap.cfg",
                initialKhz: 1000,
                speedReadBehavior: (actual) => ({ advanceMs: actual === 1000 ? 160 : actual === 2000 ? 35 : 25 })
            }),
            async (f) => {
                const start = f.getMonoMs();
                const timedProbes = [];
                const probe = f.session.tcl.probe.bind(f.session.tcl);
                f.session.tcl.probe = (cmd, timeoutMs) => {
                    timedProbes.push({ cmd, timeoutMs, elapsed: f.getMonoMs() - start });
                    return probe(cmd, timeoutMs);
                };
                await f.session.start();
                const st = f.session.stats();
                assert.strictEqual(st.adaptiveSpeed.reason, "budget_reached");
                assert.strictEqual(st.adapterSpeedKhz, 2000);
                assert.strictEqual(f.fake.adapterSpeedKhz, 2000, "overdue candidate is restored");
                assert.ok(!st.adaptiveSpeed.testedSteps.some((s) => s.requestedKhz === 8000));
                const attempted = timedProbes.findIndex(({ cmd }) => cmd === "capture {adapter speed 4000}");
                assert.ok(attempted > 0);
                assert.ok(timedProbes[attempted + 1].timeoutMs <= 600 - timedProbes[attempted + 1].elapsed);
                assert.strictEqual(
                    timedProbes[attempted + 2].cmd,
                    "capture {adapter speed 2000}",
                    "skip remaining benchmark RPCs"
                );
                assert.ok(f.getMonoMs() - start < 700, "only bounded recovery can extend tuning");
            }
        );
    });

    await scenario("startup reports only a verified recovery clock and aborts when neither restore works", async () => {
        for (const restoreBase of [true, false]) {
            const f = await createTunedSession({
                initialKhz: 2000,
                speedReadBehavior: (actual) => ({ advanceMs: actual === 2000 ? 10 : 5, fail: actual === 8000 })
            });
            f.fake.speedMap = (khz) => ({
                reject: f.fake.adapterSpeedKhz === 8000 && (khz === 4000 || !restoreBase)
            });
            try {
                if (restoreBase) {
                    await f.session.start();
                    assert.strictEqual(f.session.stats().adaptiveSpeed.reason, "restore_failed");
                    assert.strictEqual(f.session.stats().adapterSpeedKhz, 2000);
                    assert.strictEqual(f.fake.adapterSpeedKhz, 2000);
                    assert.strictEqual(f.session.stopped, false);
                } else {
                    await assert.rejects(f.session.start(), { code: "SAMPLING_CLOCK_RESTORE_FAILED" });
                    assert.strictEqual(f.session.stats().adapterSpeedKhz, null);
                    assert.strictEqual(f.session.stats().adaptiveSpeed.state, "failed");
                    assert.strictEqual(f.fake.adapterSpeedKhz, 8000);
                    assert.strictEqual(f.session.stopped, true);
                    assert.strictEqual(f.disconnects.length, 0, "startup rejection is the only notification");
                }
            } finally {
                await f.close();
            }
        }
    });

    await scenario("scheduled fallback aborts and reports Tcl reconnect failure", async () => {
        await withConnection(
            createTunedSession({
                initialKhz: 2000,
                speedReadBehavior: (actual) => ({ advanceMs: actual >= 8000 ? 2 : 16000 / actual })
            }),
            async (f) => {
                await f.session.start();
                assert.strictEqual(f.session.stats().adapterSpeedKhz, 8000);
                let reconnects = 0;
                f.session.tcl.probe = async (cmd) => {
                    assert.strictEqual(cmd, "capture {adapter speed 4000}");
                    f.session.tcl.close();
                    throw Object.assign(new Error("Tcl timeout"), { code: "OPENOCD_RPC_TIMEOUT" });
                };
                f.session._connectWithRetry = async (_port, timeoutMs) => {
                    reconnects++;
                    assert.ok(timeoutMs > 0 && timeoutMs <= 600);
                    throw new Error("Tcl reconnect refused");
                };
                f.session._speedTuner.requestStepDown();
                await f.session._sampleTick(true);
                assert.strictEqual(reconnects, 1);
                assert.strictEqual(f.session.samplingEnabled, false);
                assert.strictEqual(f.session.connectionFailed, true);
                assert.strictEqual(f.session.timer, null);
                assert.strictEqual(f.session.stats().adapterSpeedKhz, null);
                assert.strictEqual(f.disconnects.length, 1);
                assert.strictEqual(f.disconnects[0].code, "SAMPLING_CLOCK_RECONNECT_FAILED");
            }
        );
    });

    await scenario("caller wiring, Worker forwarding and write-authorization identity invariants hold", async () => {
        const fallback = Object.create(SamplingSession.prototype);
        fallback.options = { intervalMs: 5 };
        fallback.mode = "standalone";
        assert.strictEqual(fallback.stats().adapterSpeedKhz, null);
        assert.strictEqual(fallback.stats().baseAdapterSpeedKhz, null);
        assert.strictEqual(fallback.stats().adaptiveSpeed, null);

        const workerSession = new SamplingSession(
            { intervalMs: 20, adaptiveAdapterSpeed: "sampling" },
            {},
            path.join(__dirname, "helpers/sampling-worker-fixture.js")
        );
        try {
            await workerSession.start();
            const stats = (await workerSession.request("stats")).result;
            assert.strictEqual(stats.adapterSpeedKhz, null);
            assert.strictEqual(stats.adaptiveSpeed.state, "pending");
        } finally {
            await workerSession.stop();
        }

        const { run: runWorker } = require("../src/samplingWorker");
        const port = new EventEmitter();
        const messages = [];
        port.postMessage = (message) => messages.push(message);
        let workerInnerSession;
        runWorker(port, { adaptiveAdapterSpeed: false }, (options, handlers) => {
            workerInnerSession = new ManagedOpenOcdSession(options, handlers);
            return workerInnerSession;
        });
        port.emit("message", { id: 1, method: "stats", args: [] });
        await new Promise((resolve) => setImmediate(resolve));
        const statsMsg = messages.find((m) => m.id === 1);
        assert.strictEqual(statsMsg.result.adaptiveSpeed.state, "disabled");
        assert.strictEqual(statsMsg.result.adaptiveSpeed.reason, "disabled");
        await workerInnerSession.stop();
        port.emit("close");

        const createdOptions = [];
        class FakeSession {
            constructor(options) {
                createdOptions.push(options);
                this.options = options;
                this.stopped = false;
            }
            async start() {}
            async stop() {
                this.stopped = true;
                return true;
            }
            async readOnce() {
                return [{ name: "v", bytes: [1, 0, 0, 0] }];
            }
            stats() {
                return {
                    adapterSpeedKhz: 12000,
                    adaptiveSpeed: { state: "tuned", baseKhz: 2000, effectiveKhz: 12000 }
                };
            }
        }
        const vscode = {
            debug: {},
            workspace: { getConfiguration: () => ({ get: (_k, fb) => fb }) }
        };
        const Provider = loadProvider(vscode, { "./liveWatch": { ManagedOpenOcdSession: FakeSession } });
        const provider = Object.create(Provider.prototype);
        const stateMap = new Map([
            [CACHE_KEYS.debugger, "cmsis-dap.cfg"],
            [CACHE_KEYS.mcuCore, "stm32f4x.cfg"]
        ]);
        const connection = {
            probe: "cmsis-dap.cfg",
            target: "stm32f4x.cfg",
            transport: "swd",
            probeSerial: "123",
            adapterSpeedKhz: 0,
            samplingAdapterSpeedKhz: 0,
            selectionIdentity: { kind: "usb", family: "cmsis-dap", serial: "123" },
            settingsIdentity: {
                probe: "cmsis-dap.cfg",
                target: "stm32f4x.cfg",
                transport: "swd",
                probeSerial: "",
                adapterSpeedKhz: 0,
                openocd: "fake-openocd"
            }
        };
        const connService = new ProbeConnectionService({
            getConfig: () => ({
                probe: "cmsis-dap.cfg",
                target: "stm32f4x.cfg",
                transport: "swd",
                adapterSpeedKhz: 0,
                samplingAdapterSpeedKhz: 0,
                openocdPath: "fake-openocd"
            }),
            prepareConnection: async () => connection
        });
        Object.assign(provider, {
            _context: { workspaceState: { get: (k) => stateMap.get(k) } },
            _probeCoordinator: new ProbeCoordinator(),
            _samplingCoordinator: new SamplingCoordinator(),
            _debugBridge: { hasSession: false, agentStatus: () => ({ state: "none" }) },
            _resolveOpenOcdPath: async () => "fake-openocd",
            _probeConnectionService: connService,
            _resolveTclPort: async () => 6666,
            _commandContext: () => ({ cwd: "." }),
            _postSamplingStatus: () => {},
            _t: (k) => k
        });
        await provider._agentOps.withProbe(async () => "ok", { total: 1 });
        assert.strictEqual(createdOptions.at(-1).adaptiveAdapterSpeed, false);
        await provider._agentOps.withProbe(async () => "ok", { total: 10 });
        assert.strictEqual(createdOptions.at(-1).adaptiveAdapterSpeed, "agent");

        const rttHost = {
            debugLaunch: { managedServer: null, starting: false, liveSession: () => null },
            _sampling: { running: false, session: null },
            _probeCoordinator: new ProbeCoordinator(),
            _context: { workspaceState: { get: (k) => stateMap.get(k) } },
            _resolveOpenOcdPath: async () => "fake-openocd",
            _probeConnectionService: { prepare: async () => ({}) },
            _commandContext: () => ({ cwd: "." }),
            _resolveTclPort: async () => 6666,
            _downloadRunning: false,
            _chipInfoRunning: false
        };
        const rtt = new RttController(rttHost, { vscode, ManagedOpenOcdSession: FakeSession });
        await rtt._startOwnSession();
        assert.strictEqual(createdOptions.at(-1).adaptiveAdapterSpeed, false);

        // LiveWatchController status forwarding and write-authorization invariance.
        const session = new FakeSession(connection);
        provider._sampling.session = session;
        const status = provider._sampling.status();
        assert.strictEqual(status.adapterSpeedKhz, 12000);
        assert.strictEqual(status.adaptiveSpeed.state, "tuned");
        assert.strictEqual(writeConnectionIdentity(session.options).adapterSpeedKhz, 0);
        assert.doesNotThrow(() => connService.assertCurrent(session));
    });

    await scenario("chart settings popup renders sampling clock slider/switch states cleanly across locales", () => {
        for (const lang of ["en", "zh"]) {
            withView(getLiveWatchContent({ panelId: 4 }, lang), (view) => {
                const doc = view.document;
                const toggle = doc.getElementById("chartSettingsToggle");
                const popup = doc.getElementById("chartSettingsPopup");
                const option = doc.getElementById("samplingClockOption");
                const label = doc.getElementById("samplingClockLabel");
                const autoSwitch = doc.getElementById("samplingClockAuto");
                const slider = doc.getElementById("samplingClockSlider");
                const value = doc.getElementById("samplingClockValue");
                const hint = doc.getElementById("samplingClockHint");
                const hints = {
                    zh: "提高时钟频率可有效提高采样率。关闭“自适应”后，可手动设置采样时钟。",
                    en: "Setting the clock frequency can improve the sampling rate. Turn off Auto to set the sampling clock manually."
                };
                assert.strictEqual(hint.textContent, hints[lang]);
                assert.strictEqual(label.nextElementSibling, value);
                assert.strictEqual(autoSwitch.getAttribute("aria-label"), lang === "zh" ? "自适应" : "Auto");
                const controlsText = option.textContent.replace(label.textContent, "").replace(hint.textContent, "");
                assert.ok(!controlsText.includes(autoSwitch.getAttribute("aria-label")));
                assert.ok(!option.textContent.includes("1000 kHz") && !option.textContent.includes("MHz"));
                assert.ok(slider.classList.contains("write-slider"));
                assert.strictEqual(doc.getElementById("chartSettings").nextElementSibling, null);
                assert.strictEqual(slider.min, "1000");
                assert.strictEqual(slider.max, "50000");
                assert.strictEqual(slider.step, "1000");
                assert.strictEqual(autoSwitch.checked, true);
                assert.strictEqual(autoSwitch.disabled, false);
                assert.strictEqual(slider.disabled, true);
                assert.strictEqual(slider.hidden, false);

                assert.strictEqual(value.textContent, lang === "zh" ? "待采样" : "Pending");

                toggle.click();
                assert.strictEqual(popup.hidden, false);

                // While running, both switch and slider are grayed out and locked at the adaptive-selected clock.
                view.send({
                    type: "liveStatus",
                    running: true,
                    adapterSpeedKhz: 12000,
                    adaptiveSpeed: { state: "tuned", effectiveKhz: 12000 }
                });
                assert.strictEqual(autoSwitch.disabled, true);
                assert.strictEqual(slider.disabled, true);
                assert.ok(option.classList.contains("is-locked"));
                assert.strictEqual(hint.textContent, hints[lang]);
                assert.strictEqual(slider.value, "12000");
                assert.strictEqual(value.textContent, "12 MHz");

                // XR-DAP has no tuned/fallback adaptive state; its live clock still fills the readout.
                view.send({
                    type: "liveStatus",
                    running: true,
                    backend: "xrdap",
                    adapterSpeedKhz: 4000,
                    adaptiveSpeed: null
                });
                assert.strictEqual(slider.value, "4000");
                assert.strictEqual(value.textContent, "4 MHz");

                // Runtime fallback or deferred update via chartValues updates the locked slider readout live.
                view.send({
                    type: "chartValues",
                    samples: [],
                    adapterSpeedKhz: 8000,
                    adaptiveSpeed: { state: "fallback", effectiveKhz: 8000 }
                });
                assert.strictEqual(slider.value, "8000");
                assert.strictEqual(value.textContent, "8 MHz");
                assert.strictEqual(autoSwitch.disabled, true);

                // Stopping unlocks the adaptive switch while keeping the slider disabled and fixed on 8000 kHz.
                view.send({ type: "liveStatus", running: false, actualHz: 0 });
                assert.strictEqual(autoSwitch.disabled, false);
                assert.strictEqual(slider.disabled, true);
                assert.ok(!option.classList.contains("is-locked"));
                assert.strictEqual(slider.value, "8000");
                assert.strictEqual(value.textContent, "8 MHz");

                // Switching adaptive off unlocks the slider starting from 8000 kHz.
                autoSwitch.checked = false;
                autoSwitch.dispatchEvent(new view.window.Event("change"));
                assert.deepStrictEqual(view.messages.at(-1), {
                    type: "setSamplingSpeed",
                    adaptive: false,
                    speedKhz: 8000,
                    panelId: 4
                });
                assert.strictEqual(slider.disabled, false);
                assert.strictEqual(slider.hidden, false);

                // Drag preview updates readout on `input` and commits once on `change`; interaction keeps popup open.
                const sentBefore = view.messages.length;
                slider.value = "16000";
                slider.dispatchEvent(new view.window.Event("input"));
                assert.strictEqual(value.textContent, "16 MHz");
                assert.strictEqual(view.messages.length, sentBefore);
                slider.dispatchEvent(new view.window.Event("change"));
                assert.deepStrictEqual(view.messages.at(-1), {
                    type: "setSamplingSpeed",
                    adaptive: false,
                    speedKhz: 16000,
                    panelId: 4
                });
                assert.strictEqual(popup.hidden, false);

                // Turning adaptive back on re-disables the slider cleanly.
                autoSwitch.checked = true;
                autoSwitch.dispatchEvent(new view.window.Event("change"));
                assert.strictEqual(slider.disabled, true);
                assert.strictEqual(slider.hidden, false);
                assert.deepStrictEqual(view.messages.at(-1), {
                    type: "setSamplingSpeed",
                    adaptive: true,
                    panelId: 4
                });

                // An inherited adapter clock updates the readout while keeping the description fixed.
                view.send({
                    type: "samplingSpeedConfig",
                    adaptive: true,
                    samplingAdapterSpeedKhz: 0,
                    adapterSpeedKhz: 1800,
                    effectiveKhz: null,
                    adaptiveEffectiveKhz: 1800,
                    manualSpeedKhz: 16000,
                    locked: false
                });
                assert.strictEqual(value.textContent, "1.8 MHz");
                assert.strictEqual(slider.getAttribute("aria-valuetext"), "1.8 MHz");
                assert.strictEqual(hint.textContent, hints[lang]);

                // Language switch also relocalizes the fixed description.
                view.send({ type: "setLang", lang: lang === "en" ? "zh" : "en" });
                assert.strictEqual(label.textContent, lang === "en" ? "自适应采样时钟" : "Sampling clock");
                assert.strictEqual(hint.textContent, hints[lang === "en" ? "zh" : "en"]);
                view.assertHealthy();
            });
        }
    });

    await scenario("CMSIS-DAP CMD_DAP_SWJ_CLOCK rejection and restore window logs do not abort tuning", async () => {
        await withConnection(
            createTunedSession({
                probe: "cmsis-dap.cfg",
                initialKhz: 1000,
                unlimited: true,
                speedMap: (khz) => {
                    if (khz >= 14000) {
                        return {
                            reject: true,
                            logLine: "Error: CMSIS-DAP command CMD_DAP_SWJ_CLOCK failed."
                        };
                    }
                    return { actualKhz: khz };
                },
                speedReadBehavior: (actualKhz) => ({
                    advanceMs: Math.max(2, Math.round(48000 / Math.max(1000, actualKhz)))
                })
            }),
            async (ctx) => {
                const origRestore = ctx.session._speedTuner._restoreSpeed.bind(ctx.session._speedTuner);
                ctx.session._speedTuner._restoreSpeed = async (session, targetKhz, info, deadline) => {
                    ctx.session._fakeServerLog?.("Error: target communication error");
                    return origRestore(session, targetKhz, info, deadline);
                };
                await ctx.session.start();
                assert.strictEqual(ctx.session.connectionFailed, false);
                assert.strictEqual(ctx.disconnects.length, 0);
                assert.strictEqual(ctx.session.stats().adaptiveSpeed.state, "tuned");
                assert.strictEqual(ctx.session.stats().adapterSpeedKhz, 12000);
            }
        );
    });

    await scenario(
        "SWD DPIDR reconnect invalidates candidate and Examination failed recovers via arp_examine and backoff",
        async () => {
            // Post-init SWD DPIDR during probing immediately rejects 12 MHz and keeps 8 MHz without midpoint.
            await withConnection(
                createTunedSession({
                    probe: "cmsis-dap.cfg",
                    initialKhz: 2000,
                    speedReadBehavior: (actual) =>
                        actual >= 12000
                            ? { advanceMs: 1.5, logLine: "Info : SWD DPIDR 0x6ba02477" }
                            : { advanceMs: 24000 / actual }
                }),
                async (dpidr) => {
                    await dpidr.session.start();
                    assert.strictEqual(dpidr.session.stats().adapterSpeedKhz, 8000);
                    assert.strictEqual(dpidr.session.stats().adaptiveSpeed.reason, "stability_limit");
                    assert.ok(
                        !dpidr.session.stats().adaptiveSpeed.testedSteps.some((step) => step.requestedKhz === 10000)
                    );
                }
            );

            // Examination failed + one failed CPUID after arp_examine recovers after 80 ms backoff retry.
            let examinedAt = [];
            let restoreAttempts = 0;
            let failAt8000 = false;
            const backoffs = [];
            const recovery = await createTunedSession({
                probe: "cmsis-dap.cfg",
                initialKhz: 4000,
                speedReadBehavior: (actual, _requested, cmd) => {
                    if (actual === 8000 && !failAt8000) return { advanceMs: 2 };
                    if (actual === 8000 && failAt8000) {
                        return {
                            advanceMs: 2,
                            fail: true,
                            logLine: "Error: [stm32h7x.cpu0] Examination failed"
                        };
                    }
                    if (actual === 4000 && failAt8000 && /0xe000ed00/i.test(cmd)) {
                        restoreAttempts++;
                        return restoreAttempts === 1
                            ? { advanceMs: 0.5, fail: true }
                            : { advanceMs: 0.5, logLine: "Info : SWD DPIDR 0x6ba02477" };
                    }
                    return { advanceMs: 6 };
                }
            });
            const origSchedule = recovery.session._speedTuner.clock.schedule;
            recovery.session._speedTuner.clock.schedule = (fn, ms) => {
                const id = origSchedule(fn, ms);
                if (ms === 80) {
                    backoffs.push(ms);
                    setImmediate(() => {
                        recovery.addMonoMs(ms);
                        void recovery.fakeClock.advance(ms);
                    });
                }
                return id;
            };
            recovery.fake.onExamine = (khz) => {
                examinedAt.push(khz);
                recovery.session._fakeServerLog("Info : SWD DPIDR 0x6ba02477");
            };
            try {
                await recovery.session.start();
                assert.strictEqual(recovery.session.stats().adapterSpeedKhz, 8000);
                recovery.session.setSamplingEnabled(true);
                failAt8000 = true;
                await recovery.session._sampleTick();
                await recovery.session._sampleTick();
                assert.ok(examinedAt.includes(4000), "restore must invoke arp_examine after Examination failed");
                assert.deepStrictEqual(backoffs, [80], "restore backs off 80 ms before retrying CPUID");
                assert.strictEqual(restoreAttempts, 2, "restore retries CPUID once after backoff");
                assert.strictEqual(recovery.session.stats().adapterSpeedKhz, 4000);
                assert.strictEqual(recovery.session.stats().adaptiveSpeed.state, "fallback");
                assert.strictEqual(recovery.disconnects.length, 0);
            } finally {
                await recovery.close();
            }
        }
    );

    await scenario(
        "recovery falls below high script baseline (4000 -> 2000 kHz) and includes adaptiveSpeed on total failure",
        async () => {
            // Simulate STM32H7 (4000 kHz baseline) where 8000 fails and 4000 also fails restore, but 2000 recovers.
            let brokenAbove2000 = false;
            const floor = await createTunedSession({
                probe: "cmsis-dap.cfg",
                initialKhz: 4000,
                speedReadBehavior: (actual) => {
                    if (brokenAbove2000 && actual > 2000) return { advanceMs: 1, fail: true };
                    return { advanceMs: actual >= 8000 ? 2 : 6 };
                }
            });
            const floorSchedule = floor.session._speedTuner.clock.schedule;
            floor.session._speedTuner.clock.schedule = (fn, ms) => {
                const id = floorSchedule(fn, ms);
                if (ms === 80) {
                    setImmediate(() => {
                        floor.addMonoMs(ms);
                        void floor.fakeClock.advance(ms);
                    });
                }
                return id;
            };
            try {
                await floor.session.start();
                assert.strictEqual(floor.session.stats().adapterSpeedKhz, 8000);
                floor.session.setSamplingEnabled(true);
                brokenAbove2000 = true;
                await floor.session._sampleTick();
                await floor.session._sampleTick();
                assert.strictEqual(floor.session.stats().adapterSpeedKhz, 2000);
                assert.strictEqual(floor.session.stats().adaptiveSpeed.state, "fallback");
                assert.strictEqual(floor.disconnects.length, 0);
            } finally {
                await floor.close();
            }

            // When even safe floors fail, SAMPLING_CLOCK_RESTORE_FAILED attaches adaptiveSpeed context.
            const fatal = await createTunedSession({
                probe: "cmsis-dap.cfg",
                initialKhz: 4000,
                speedReadBehavior: (actual) => ({ advanceMs: actual === 4000 ? 6 : 2, fail: actual === 8000 })
            });
            fatal.fake.speedMap = (khz) => ({
                reject: fatal.fake.adapterSpeedKhz === 8000 && khz <= 4000
            });
            try {
                await assert.rejects(fatal.session.start(), (error) => {
                    assert.strictEqual(error.code, "SAMPLING_CLOCK_RESTORE_FAILED");
                    assert.strictEqual(error.details.adaptiveSpeed.baseKhz, 4000);
                    assert.ok(Array.isArray(error.details.adaptiveSpeed.testedSteps));
                    assert.ok(error.details.adaptiveSpeed.testedSteps.some((step) => step.requestedKhz === 8000));
                    return true;
                });
            } finally {
                await fatal.close();
            }
        }
    );

    await scenario("TCP and high-RTT sessions drop from baseline only after sustained failures", async () => {
        for (const backendKind of ["tcp", "usb"]) {
            let failReads = false;
            await withConnection(
                createTunedSession({
                    initialKhz: 4000,
                    options: { backendKind },
                    cpuidAdvanceMs: 3.5,
                    speedReadBehavior: (actual, _requested, cmd) => ({
                        advanceMs: 1,
                        fail: failReads && actual === 4000 && !/^(?:ocd_)?read_memory 0xe000ed00 32 1$/i.test(cmd)
                    })
                }),
                async (f) => {
                    await f.session.start();
                    const reason = backendKind === "tcp" ? "tcp_backend" : "high_rtt_link";
                    assert.strictEqual(f.session.stats().adaptiveSpeed.reason, reason);
                    assert.deepStrictEqual(f.session.stats().adaptiveSpeed.testedSteps, []);
                    f.session.setSamplingEnabled(true);
                    failReads = true;
                    await f.session._sampleTick();
                    f.addMonoMs(50);
                    await f.session._sampleTick();
                    assert.strictEqual(f.session.stats().adapterSpeedKhz, 4000, reason);
                    f.addMonoMs(210);
                    await f.session._sampleTick();
                    assert.strictEqual(f.session.stats().adapterSpeedKhz, 2000, reason);
                    assert.strictEqual(f.session.stats().adaptiveSpeed.state, "fallback");

                    f.session._handlePollingFailure("Polling failed");
                    f.addMonoMs(100);
                    f.session._handlePollingFailure("Polling failed");
                    assert.strictEqual(f.session._speedTuner.hasPendingStepDown(), false, reason);
                    f.addMonoMs(3000);
                    await f.fakeClock.advance(3000);
                    f.session._handlePollingFailure("Polling failed");
                    await f.session._sampleTick();
                    assert.strictEqual(f.session.stats().adapterSpeedKhz, 1000, reason);
                    assert.strictEqual(f.session._speedTuner.canStepDown(), false);
                    assert.strictEqual(f.disconnects.length, 0);
                }
            );
        }
    });

    await scenario("A captured adapter speed error rejects the reported clock before CPUID verification", async () => {
        await withConnection(
            createTunedSession({
                probe: "stlink-hla.cfg",
                initialKhz: 4000,
                speedReadBehavior: () => ({ advanceMs: 1 }),
                speedMap: (khz) => {
                    if (khz === 2000) {
                        return {
                            actualKhz: 4000,
                            reportedKhz: 2000,
                            logLine:
                                "Unable to match requested speed 2000 kHz, using 1800 kHz\nUnable to set adapter speed"
                        };
                    }
                    if (khz === 1000) {
                        return {
                            actualKhz: 950,
                            logLine: "Unable to match requested speed 1000 kHz, using 950 kHz"
                        };
                    }
                    return { actualKhz: khz };
                }
            }),
            async (f) => {
                await f.session.start();
                assert.strictEqual(f.session.stats().adapterSpeedKhz, 4000);
                const start = f.fake.commands.length;
                f.session.setSamplingEnabled(true);
                f.session._handlePollingFailure("Polling failed");
                f.session._handlePollingFailure("Polling failed");
                await f.session._sampleTick();
                assert.deepStrictEqual(f.fake.commands.slice(start, start + 2), [
                    "adapter speed 2000",
                    "adapter speed 1000"
                ]);
                assert.strictEqual(f.session.stats().adapterSpeedKhz, 950);
                assert.strictEqual(f.fake.adapterSpeedKhz, 950);
                assert.strictEqual(f.disconnects.length, 0);
            }
        );
    });

    await scenario(
        "Nu-Link bare HID errors in capture response reject speed step-down even when CPUID stays readable",
        async () => {
            for (const errLine of ["hid_write", "hid_read_timeout"]) {
                await withConnection(
                    createTunedSession({
                        probe: "nulink.cfg",
                        initialKhz: 4000,
                        speedReadBehavior: () => ({ advanceMs: 1 }),
                        speedMap: (khz) =>
                            khz === 2000 ? { actualKhz: 4000, reportedKhz: 2000, logLine: errLine } : { actualKhz: khz }
                    }),
                    async (direct) => {
                        await direct.session.start();
                        const restored2000 = await direct.session._speedTuner._restoreSpeed(
                            direct.session,
                            2000,
                            { expectedCpuid: 0x410fc241, readCmd: "read_memory" },
                            direct.session._speedTuner.clock.monotonicMs() + 5000
                        );
                        assert.strictEqual(restored2000, 0, errLine + " must fail _restoreSpeed directly");

                        const start = direct.fake.commands.length;
                        direct.session.setSamplingEnabled(true);
                        direct.session._handlePollingFailure("Polling failed");
                        direct.session._handlePollingFailure("Polling failed");
                        await direct.session._sampleTick();
                        assert.deepStrictEqual(direct.fake.commands.slice(start, start + 2), [
                            "adapter speed 2000",
                            "adapter speed 1000"
                        ]);
                        assert.strictEqual(direct.session.stats().adapterSpeedKhz, 1000, errLine);
                        assert.strictEqual(direct.fake.adapterSpeedKhz, 1000, errLine);
                        assert.strictEqual(direct.disconnects.length, 0, errLine);
                    }
                );

                await withConnection(
                    createTunedSession({
                        probe: "nulink.cfg",
                        initialKhz: 4000,
                        speedReadBehavior: () => ({ advanceMs: 1 }),
                        speedMap: (khz) =>
                            khz <= 2000 ? { actualKhz: 4000, reportedKhz: khz, logLine: errLine } : { actualKhz: khz }
                    }),
                    async (bothFail) => {
                        await bothFail.session.start();
                        const restored1000 = await bothFail.session._speedTuner._restoreSpeed(
                            bothFail.session,
                            1000,
                            { expectedCpuid: 0x410fc241, readCmd: "read_memory" },
                            bothFail.session._speedTuner.clock.monotonicMs() + 5000,
                            { allowLower: true, maxExclusiveKhz: 4000 }
                        );
                        assert.strictEqual(restored1000, 0, errLine + " at 1000 kHz must also be rejected");
                    }
                );
            }
        }
    );

    console.log("Adaptive sampling speed tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
