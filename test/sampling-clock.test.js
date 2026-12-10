"use strict";

const assert = require("assert");
const { scheduleSamplingTick, createWallAnchoredSampleClock } = require("../src/samplingClock");
const { createWindowsTimerResolution } = require("../src/windowsTimerResolution");
const { FakeClock } = require("./helpers/fake-clock");
const { scenario } = require("./helpers/scenario");

(async () => {
    let beginCalls = 0;
    let endCalls = 0;
    const controller = createWindowsTimerResolution("win32", () => ({
        load: (name) => {
            assert.strictEqual(name, "winmm.dll");
            return {
                func: (_convention, name) =>
                    name === "timeBeginPeriod"
                        ? (period) => {
                              assert.strictEqual(period, 1);
                              beginCalls++;
                              return 0;
                          }
                        : (period) => {
                              assert.strictEqual(period, 1);
                              endCalls++;
                              return 0;
                          }
            };
        }
    }));
    assert.strictEqual(controller.acquire(), true);
    assert.strictEqual(controller.acquire(), true);
    assert.strictEqual(beginCalls, 1, "Concurrent sessions must share one resolution request");
    controller.release();
    assert.strictEqual(endCalls, 0);
    controller.release();
    controller.release();
    assert.strictEqual(endCalls, 1, "The final session must restore the prior timer resolution");

    const unavailable = createWindowsTimerResolution("win32", () => {
        throw new Error("Native timer unavailable");
    });
    assert.strictEqual(unavailable.acquire(), false);
    assert.strictEqual(unavailable.acquire(), false);
    unavailable.release();
    assert.strictEqual(
        createWindowsTimerResolution("linux", () => assert.fail("Must not load Windows FFI")).acquire(),
        false
    );

    let fired = false;
    const cancelled = scheduleSamplingTick(
        25,
        () => {
            fired = true;
        },
        { platform: "win32", highResolution: false }
    );
    cancelled.cancel();
    await new Promise((resolve) => setTimeout(resolve, 45));
    assert.strictEqual(fired, false, "Cancelled sampling must not read the target");
    await new Promise((resolve) => scheduleSamplingTick(0, resolve, { platform: "win32", highResolution: false }));

    await scenario("Windows sleeps with a fine timer and keeps the coarse fallback", async () => {
        for (const highResolution of [true, false]) {
            const fake = new FakeClock();
            const sleeps = [];
            let firstYieldAt;
            const clock = {
                monotonicMs: fake.now,
                schedule(callback, delay) {
                    sleeps.push(delay);
                    return fake.schedule(callback, highResolution ? delay : 15.6);
                },
                immediate(callback) {
                    firstYieldAt ??= fake.now();
                    return fake.schedule(callback, 0.25);
                },
                cancel: fake.cancel,
                cancelImmediate: fake.cancel
            };
            const options = { platform: "win32", highResolution, clock };
            const started = fake.now();
            let firedAt = null;
            scheduleSamplingTick(4.5, () => (firedAt = fake.now()), options);
            await fake.advance(4);
            assert.strictEqual(firedAt, null, "an early wake must not read before the deadline");
            await fake.advance(1);
            assert.ok(firedAt >= started + 4.5 && firedAt <= started + 5);
            assert.deepStrictEqual(sleeps, highResolution ? [3] : []);
            assert.strictEqual(firstYieldAt, started + (highResolution ? 3 : 0));

            const timer = scheduleSamplingTick(5, () => assert.fail("cancelled timer fired"), options);
            await fake.advance(4);
            timer.cancel();
            await fake.advance(10);
        }
    });
    await scenario(
        "Wall-anchored sample clock keeps sub-ms monotonic precision and re-anchors forward after wall jumps",
        async () => {
            let wall = 1_700_000_000_000;
            let mono = 100.25;
            const sampleNow = createWallAnchoredSampleClock(
                () => wall,
                () => mono
            );
            const t0 = sampleNow();
            assert.strictEqual(t0, wall);
            // Normal sub-millisecond advance ignores coarse wall ticks.
            mono += 0.375;
            assert.strictEqual(sampleNow(), t0 + 0.375);
            // Small wall jitter (<250 ms) keeps smooth monotonic timestamps.
            wall += 15;
            mono += 0.625;
            assert.strictEqual(sampleNow(), t0 + 1);
            // Forward jump (OS sleep / NTP step >250 ms) re-anchors forward.
            wall += 30_000;
            mono += 2;
            const afterSleep = sampleNow();
            assert.strictEqual(afterSleep, wall);
            // Backward wall jump (NTP step back) never moves timestamps backward.
            wall -= 10_000;
            mono += 0.5;
            assert.strictEqual(sampleNow(), afterSleep + 0.5);
        }
    );
    console.log("Sampling clock lifecycle and cancellation tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
