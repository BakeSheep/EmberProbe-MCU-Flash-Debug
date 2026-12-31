"use strict";
const assert = require("assert");
const { ManagedOpenOcdSession } = require("../src/liveWatch");

const { FakeClock } = require("./helpers/fake-clock");
const { FakeOpenOcdServer } = require("./helpers/fake-openocd-server");
const { scenario } = require("./helpers/scenario");

(async () => {
    // -------------------------------------------------------------
    // 2. Fast calibration and adaptive backoff after an explicit rate change
    // -------------------------------------------------------------
    {
        const session = new ManagedOpenOcdSession({ intervalMs: 5, mode: "standalone" }, {});
        assert.strictEqual(session.targetIntervalMs, 5);
        assert.strictEqual(session.effectiveIntervalMs, 100, "Must warm up at 100 ms");

        for (let i = 0; i < 4; i++) session._recordCycle(1.0);
        assert.strictEqual(session.effectiveIntervalMs, 5, "Fast probe should leave warm-up after four reads");
        session.setIntervalMs(20);
        assert.strictEqual(session.effectiveIntervalMs, 20, "User changes should apply without a slow ramp");
        assert.strictEqual(session.stats().actualHz, 0, "A rate change must discard samples from the old target");
        session.setIntervalMs(5);
        assert.strictEqual(session.effectiveIntervalMs, 5);
        session.setIntervalMs(5);
        assert.strictEqual(session.effectiveIntervalMs, 5, "Repeating the target must not restart warm-up");

        const slowSession = new ManagedOpenOcdSession({ intervalMs: 100 }, {});
        slowSession._recentDurations = [20, 20, 20, 20];
        slowSession.setIntervalMs(5);
        assert.strictEqual(slowSession.targetIntervalMs, 5);
        assert.strictEqual(slowSession.effectiveIntervalMs, 20 / 0.85, "Slow probes retain a measured safety margin");

        // In debug mode, threshold is 40%
        const debugSession = new ManagedOpenOcdSession({ intervalMs: 10, mode: "debug" }, {});
        debugSession.effectiveIntervalMs = 10;
        debugSession._warmingUp = false;
        // 40% of 10 is 4.0 ms. Durations of 4.5 ms should trigger backoff.
        for (let i = 0; i < 32; i++) {
            debugSession._recordCycle(4.5);
        }
        debugSession._lastAdaptiveEvalAt = debugSession.clock.monotonicMs() - 1500;
        debugSession._evaluateAdaptiveSchedule();
        assert.strictEqual(debugSession.effectiveIntervalMs, 15, "Debug mode must back off at 40% threshold");
    }

    await scenario(
        "standalone 200 Hz ignores isolated stalls and recovers directly from sustained read load",
        async () => {
            const clock = new FakeClock();
            const session = new ManagedOpenOcdSession({ intervalMs: 5, clock: { monotonicMs: clock.now } }, {});
            const measure = async (duration, last = duration) => {
                for (let i = 0; i < 31; i++) session._recordCycle(duration, true, clock.now());
                await clock.advance(500);
                session._recordCycle(last, true, clock.now());
            };
            session._warmUp(0.5);
            await measure(0.5, 200);
            assert.strictEqual(session.effectiveIntervalMs, 5, "a single stall should not create a lower rate plateau");

            await measure(8);
            assert.strictEqual(session.effectiveIntervalMs, 5, "one evaluation alone does not change the period");
            await measure(8);
            assert.strictEqual(session.effectiveIntervalMs, 8 / 0.85, "sustained load needs more time");
            assert.strictEqual(session._consecutiveSuccesses, 0);
            assert.ok(session.stats().actualHz > 0, "a period change keeps the live rate window");

            await measure(0.5);
            assert.strictEqual(session.effectiveIntervalMs, 8 / 0.85);
            await measure(0.5);
            assert.strictEqual(session.effectiveIntervalMs, 5, "recovery should go directly to the measured interval");
        }
    );

    // -------------------------------------------------------------
    // 5. Managed debug mode: Single response file round-trip & empty console output
    // -------------------------------------------------------------
    {
        const fake = new FakeOpenOcdServer();
        await fake.start();
        fake.seed(0x20000000, [0x11, 0x22, 0x33, 0x44]);
        fake.seed(0x20000020, [0x55, 0x66, 0x77, 0x88]);

        const session = new ManagedOpenOcdSession({ intervalMs: 20, mode: "debug" }, {});
        session.tcl.attach(await fake.connect());

        const initialCmdCount = fake.commands.length;
        const samples = await session.readOnce([
            { name: "v1", address: 0x20000000, size: 4 },
            { name: "v2", address: 0x20000020, size: 4 }
        ]);

        assert.strictEqual(samples.length, 2);
        assert.deepStrictEqual(samples[0].bytes, [0x11, 0x22, 0x33, 0x44]);
        assert.deepStrictEqual(samples[1].bytes, [0x55, 0x66, 0x77, 0x88]);

        // Debug mode must use response file and return empty string over Tcl socket
        assert.ok(
            fake.responses.every((r) => r === ""),
            "Debug mode Tcl responses must be silent/empty"
        );
        // Batched read should have added only 1 command to fake.commands for the 2 groups
        const addedCmds = fake.commands.slice(initialCmdCount);
        assert.strictEqual(addedCmds.length, 1, "Batched read in debug mode must perform only 1 RPC command");

        await session.stop();
        await fake.stop();
    }

    // -------------------------------------------------------------
    // 6. Pause reason and gap markers
    // -------------------------------------------------------------
    {
        const session = new ManagedOpenOcdSession({ intervalMs: 10, mode: "standalone" }, {});
        session.setSamplingEnabled(false);
        assert.strictEqual(session.stats().pauseReason, "paused");

        session.setPauseReason("backpressure");
        assert.strictEqual(session.stats().pauseReason, "backpressure");

        await session.stop();
        assert.strictEqual(session.stats().pauseReason, "stopped");
    }

    console.log("Adaptive sampling tests passed");
})().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
