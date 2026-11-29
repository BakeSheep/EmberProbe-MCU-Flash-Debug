"use strict";

const assert = require("assert");
const { EventEmitter } = require("events");
const { ManagedOpenOcdSession } = require("../src/liveWatch");
const { run } = require("../src/samplingWorker");
const { FakeClock } = require("./helpers/fake-clock");
const { loadModule } = require("./helpers/load-module");
const { scenario } = require("./helpers/scenario");

const serialLine = "Info : Using CMSIS-DAPv2 interface with VID:PID=0x1a86:0x8012, serial=D861FE88D88E";
const identity = { uid: "002D00673135511434343235" };
const watch = { name: "value", address: 0x20000000, size: 4 };

function fakeSocket() {
    return Object.assign(new EventEmitter(), {
        destroyed: false,
        setNoDelay() {},
        write(_data, callback) {
            callback?.();
        },
        destroy() {
            this.destroyed = true;
        }
    });
}

function setup(options = {}, Session = ManagedOpenOcdSession) {
    const clock = new FakeClock();
    const gaps = [];
    const disconnects = [];
    const session = new Session(
        {
            probe: "cmsis-dap.cfg",
            target: "stm32c5x.cfg",
            adaptiveAdapterSpeed: "sampling",
            ...options,
            clock: {
                now: clock.now,
                monotonicMs: clock.now,
                sampleNow: clock.now,
                schedule: clock.schedule,
                cancel: clock.cancel
            }
        },
        {
            onSampleGap: (gap) => gaps.push(gap),
            onDisconnect: (error) => disconnects.push(error)
        }
    );
    const socket = fakeSocket();
    session.tcl.attach(socket);
    session._startCompleted = true;
    session._scheduleNext = () => {};
    session.setSamplingPlan({ graphItems: [watch], sidebarItems: [], unlimited: true });
    session._speedTuner.needsPreCycle = () => false;
    const recovery = session.samplingRecovery;
    recovery.observeLine(serialLine);
    recovery.confirm(identity);
    const exit = Promise.withResolvers();
    session.server.terminate = () => exit.promise;
    return { session, recovery, clock, gaps, disconnects, socket, exit };
}

async function main() {
    await scenario(
        "a stalled sampling RPC is discarded and restarts only on the confirmed probe and target",
        async () => {
            const { session, recovery, clock, gaps, disconnects, socket, exit } = setup();
            assert.strictEqual(recovery.launchOptions().targetCheck.target, "stm32c5x.cfg");
            const previousServer = session.server;
            const targetEpoch = session.targetEpoch;
            session._readItems = async () => {
                await session.tcl.send("unanswered sampling read", "memory-scatter");
                assert.fail("the failed RPC must be rejected");
            };
            let starts = 0;
            session.start = async () => {
                starts++;
                assert.notStrictEqual(session.server, previousServer);
                assert.strictEqual(recovery.launchOptions().adapterSerial, "D861FE88D88E");
                assert.deepStrictEqual(recovery.launchOptions().targetCheck.expected, identity);
                recovery.observeLine(serialLine);
                recovery.confirm(identity);
                session.tcl.attach(fakeSocket());
                session._startCompleted = true;
            };
            const tick = session._sampleTick(true);
            assert.strictEqual(session.tcl.queue.length, 1);
            const queuedRead = assert.rejects(session._acquireExclusive(clock.now() + 2500), {
                code: "OPENOCD_RPC_TIMEOUT"
            });
            await clock.advance(2000);
            await tick;
            await queuedRead;
            assert.strictEqual(starts, 0, "do not reopen until the original process exits");
            assert.strictEqual(session.stats().recoveringSampling, true);
            assert.strictEqual(session.targetEpoch, targetEpoch + 1);
            assert.strictEqual(socket.destroyed, true);
            assert.strictEqual(session.tcl.queue.length, 0);
            assert.strictEqual(session.samplingEnabled, false);
            await assert.rejects(session._acquireExclusive(), { code: "OPENOCD_RPC_TIMEOUT" });
            await clock.advance(300);
            exit.resolve(true);
            await clock.advance(0);
            assert.strictEqual(starts, 1);
            assert.strictEqual(session.stats().samplingTimeoutRecoveries, 1);
            assert.strictEqual(session.stats().recoveringSampling, false);
            assert.strictEqual(session.samplingEnabled, true);
            assert.deepStrictEqual(disconnects, []);
            assert.deepStrictEqual(gaps, [
                { startT: 1000, endT: 3300, batches: 0, sidebar: true, reason: "sampling-rpc-timeout" }
            ]);
            const nextRead = session.tcl.send("next sampling read", "memory-scatter");
            socket.emit("data", "obsolete response\x1a");
            session.tcl.socket.emit("data", "current response\x1a");
            assert.strictEqual(await nextRead, "current response");
            await session.stop();
        }
    );

    await scenario("a failed restart retains the original timeout and emits one disconnect", async () => {
        for (const failure of ["exit", "probe", "missing target", "different target"]) {
            const { session, recovery, clock, gaps, disconnects, exit } = setup();
            session.start = async () => {
                assert.notStrictEqual(failure, "exit");
                recovery.observeLine(failure === "probe" ? serialLine.replace("D861FE88D88E", "another") : serialLine);
                const observed = failure === "different target" ? { uid: "112D00673135511434343235" } : identity;
                recovery.confirm(failure === "missing target" ? null : observed);
            };
            session._readingSamplingFrame = true;
            const read = assert.rejects(session.tcl.send("read", "memory-read"), { code: "OPENOCD_RPC_TIMEOUT" });
            exit.resolve(failure !== "exit");
            await clock.advance(2000);
            await read;
            assert.strictEqual(session.stopped, true, failure);
            assert.strictEqual(session.stats().recoveringSampling, false);
            assert.strictEqual(disconnects.length, 1);
            assert.strictEqual(disconnects[0].details.samplingTimeout.code, "OPENOCD_RPC_TIMEOUT");
            assert.strictEqual(
                disconnects[0].code,
                failure === "exit" ? "PROBE_EXIT_UNCONFIRMED" : "SAMPLING_RECOVERY_IDENTITY_UNCONFIRMED"
            );
            assert.deepStrictEqual(gaps, []);
        }
    });

    await scenario(
        "a stalled SWD initialization on the same probe gets one more process within the budget",
        async () => {
            for (const blockedBy of [null, "serial", "limit"]) {
                const { session, recovery, clock, gaps, disconnects, exit } = setup();
                const firstRestartExit = Promise.withResolvers();
                let starts = 0;
                session.start = async () => {
                    starts++;
                    recovery.observeLine(
                        blockedBy === "serial" ? serialLine.replace("D861FE88D88E", "another") : serialLine
                    );
                    if (starts === 1) session.server.terminate = () => firstRestartExit.promise;
                    if (starts === 1 || blockedBy === "limit")
                        throw Object.assign(new Error("SWD initialization stalled"), {
                            code: "OPENOCD_START_FAILED",
                            retryable: true
                        });
                    recovery.confirm(identity);
                    session.tcl.attach(fakeSocket());
                    session._startCompleted = true;
                };
                session._readingSamplingFrame = true;
                const read = assert.rejects(session.tcl.send("read", "memory-read"), { code: "OPENOCD_RPC_TIMEOUT" });
                exit.resolve(true);
                await clock.advance(2000);
                await read;
                assert.strictEqual(starts, 1, "the candidate child must exit before the second attempt");
                firstRestartExit.resolve(true);
                await clock.advance(0);
                assert.strictEqual(starts, !blockedBy || blockedBy === "limit" ? 2 : 1);
                assert.strictEqual(session.stopped, !!blockedBy);
                assert.strictEqual(disconnects.length, blockedBy ? 1 : 0);
                assert.strictEqual(gaps.length, blockedBy ? 0 : 1);
                await session.stop();
            }
        }
    );

    await scenario("a replacement OpenOCD exiting before Tcl listens can reopen the same probe once", async () => {
        const children = [];
        const processModule = loadModule("src/openocdProcess.js", {
            child_process: {
                spawn() {
                    const child = Object.assign(new EventEmitter(), {
                        stdout: new EventEmitter(),
                        stderr: new EventEmitter(),
                        exitCode: null,
                        close(code) {
                            this.exitCode = code;
                            this.emit("close", code);
                        }
                    });
                    children.push(child);
                    return child;
                }
            }
        });
        const { ManagedOpenOcdSession: Session } = loadModule("src/liveWatch.js", {
            "./openocdProcess": { ...processModule, managedServerLaunch: () => ({ executable: "fixture" }) },
            "./samplingRecovery": loadModule("src/samplingRecovery.js", { "./openocdProcess": processModule })
        });
        for (const outcome of ["recover", "fail", "stop"]) {
            children.length = 0;
            const { session, clock, exit, gaps, disconnects } = setup({ adapterSpeedKhz: 1000 }, Session);
            let connects = 0;
            session._connectWithRetry = async () => {
                connects++;
                return fakeSocket();
            };
            session.tcl.detectNoEcho = async () => true;
            session._detectScatter = async () => {};
            session._readingSamplingFrame = true;
            const read = assert.rejects(session.tcl.send("read", "memory-read"), { code: "OPENOCD_RPC_TIMEOUT" });
            exit.resolve(true);
            await clock.advance(2000);
            await read;
            assert.strictEqual(children.length, 1);
            children[0].stderr.emit("data", serialLine + "\n");
            const stopping = outcome === "stop" && session.stop();
            children[0].close(1);
            await clock.advance(20);
            if (stopping) {
                assert.strictEqual(await stopping, true);
                assert.strictEqual(children.length, 1);
                assert.deepStrictEqual(disconnects, []);
                assert.deepStrictEqual(gaps, []);
                continue;
            }
            assert.strictEqual(children.length, 2, "the real close handler allows one more start");
            children[1].stderr.emit("data", serialLine + "\n");
            if (outcome === "fail") {
                children[1].close(1);
                await clock.advance(20);
                assert.strictEqual(children.length, 2);
                assert.strictEqual(session.stopped, true);
                assert.deepStrictEqual(
                    disconnects.map((error) => error.code),
                    ["OPENOCD_START_FAILED"]
                );
                assert.deepStrictEqual(gaps, []);
                continue;
            }
            children[1].stderr.emit(
                "data",
                `EP_TARGET_ID uid=${identity.uid}\nListening on port 6666 for tcl connections\n`
            );
            await clock.advance(20);
            assert.strictEqual(connects, 1, "only the listening process opens a Tcl connection");
            assert.strictEqual(session.samplingEnabled, true);
            assert.strictEqual(gaps.length, 1);
            assert.deepStrictEqual(disconnects, []);
            const stopped = session.stop();
            children[1].close(0);
            assert.strictEqual(await stopped, true);
        }
    });

    await scenario("a foreground read timeout stops the session", async () => {
        const { session, clock, disconnects } = setup();
        const read = assert.rejects(session.tcl.send("read", "memory-read"), { code: "OPENOCD_RPC_TIMEOUT" });
        await clock.advance(2000);
        await read;
        assert.strictEqual(session.stopped, true);
        assert.strictEqual(disconnects.length, 1);
        assert.strictEqual(disconnects[0].code, "OPENOCD_RPC_TIMEOUT");
    });

    await scenario("a burst of timeouts delays the next restart and an explicit stop cancels the wait", async () => {
        for (const stop of [true, false]) {
            const { session, recovery, clock, gaps, disconnects, exit } = setup();
            recovery.attempts = [500, 700, 900];
            let starts = 0;
            session.start = async () => {
                starts++;
                recovery.observeLine(serialLine);
                recovery.confirm(identity);
                session.tcl.attach(fakeSocket());
            };
            session._readingSamplingFrame = true;
            const read = assert.rejects(session.tcl.send("read", "memory-read"), { code: "OPENOCD_RPC_TIMEOUT" });
            exit.resolve(true);
            await clock.advance(2000);
            await read;
            await clock.advance(27499);
            assert.strictEqual(starts, 0);
            assert.strictEqual(session.stats().recoveringSampling, true);
            if (stop) assert.strictEqual(await session.stop(), true);
            await clock.advance(1);
            assert.strictEqual(starts, stop ? 0 : 1);
            assert.strictEqual(session.stats().recoveringSampling, false);
            assert.strictEqual(gaps.length, stop ? 0 : 1);
            assert.deepStrictEqual(disconnects, []);
            if (gaps.length) assert.strictEqual(gaps[0].endT - gaps[0].startT, 29500);
            await session.stop();
        }
    });

    await scenario("recovery requires standalone USB Bulk sampling and a usable target UID", async () => {
        for (const options of [{ target: "esp32.cfg" }, { backendKind: "tcp" }, { mode: "debug" }, {}]) {
            const { session, recovery, clock, disconnects } = setup(options);
            if (Object.keys(options).length) assert.strictEqual(recovery.launchOptions(), session.options);
            else recovery.confirm({ uid: "000000000000000000000000" });
            session._readingSamplingFrame = true;
            const read = assert.rejects(session.tcl.send("read", "memory-read"), { code: "OPENOCD_RPC_TIMEOUT" });
            await clock.advance(session.tcl.rpcTimeoutMs);
            await read;
            assert.strictEqual(session.stopped, true);
            assert.strictEqual(disconnects.length, 1);
        }
    });

    await scenario("stopping a recovering session cancels the restart", async () => {
        const { session, clock, exit, gaps, disconnects } = setup();
        session.start = async () => assert.fail("an explicit stop cancels the restart");
        session._readingSamplingFrame = true;
        const read = assert.rejects(session.tcl.send("read", "memory-read"), { code: "OPENOCD_RPC_TIMEOUT" });
        await clock.advance(2000);
        await read;
        const stopped = session.stop();
        exit.resolve(true);
        assert.strictEqual(await stopped, true);
        await clock.advance(0);
        assert.strictEqual(session.stats().recoveringSampling, false);
        assert.strictEqual(session.samplingEnabled, false);
        assert.deepStrictEqual(gaps, []);
        assert.deepStrictEqual(disconnects, []);
    });

    scenario("the Worker preserves the ordering of a recovery gap during host backpressure", () => {
        const port = new EventEmitter();
        const batches = [];
        port.postMessage = (message) => {
            if (message.event === "samples") batches.push(...message.batch);
        };
        let handlers;
        run(port, {}, (options, callbacks) => {
            handlers = callbacks;
            return new ManagedOpenOcdSession(options, callbacks);
        });
        const sample = (t) => handlers.onSample([{ name: "value", bytes: [1] }], t, { sidebarNames: ["value"] });
        sample(100);
        sample(110);
        const gap = { startT: 120, endT: 3300, batches: 0, sidebar: true, reason: "sampling-rpc-timeout" };
        handlers.onSampleGap(gap);
        sample(3400);
        port.emit("message", { ack: true });
        assert.deepStrictEqual(
            batches.map((batch) => batch.gap || batch.t),
            [100, 110, gap, 3400]
        );
        port.emit("close");
    });
    console.log("Sampling timeout recovery tests passed");
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
