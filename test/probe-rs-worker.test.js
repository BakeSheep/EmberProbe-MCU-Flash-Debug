"use strict";
const assert = require("assert");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { waitFor } = require("./helpers/wait");
const { SamplingSession } = require("../src/samplingSession");
const { NativeDebugSession } = require("../src/services/nativeDebug");
async function main() {
    await scenario("real child frames cross the sampling Worker and stop with confirmed exit", async () => {
        const received = [];
        const errors = [];
        const session = new SamplingSession(
            {
                samplingBackend: "probe-rs",
                nativeExecutable: process.execPath,
                nativeArgs: [path.join(__dirname, "fixtures", "fake-native-sampler.js")],
                native: { elfSha256: "digest" }
            },
            {
                onSample: (samples) => received.push(samples),
                onError: (error) => errors.push(error)
            }
        );
        const plan = (name) => ({
            graphItems: [{ name, address: 0x20000000, size: 4 }],
            sidebarItems: [],
            graphIntervalMs: 10,
            unlimited: true,
            ramSectionRanges: [{ start: 0x20000000, end: 0x20001000 }]
        });
        try {
            session.setSamplingPlan(plan("first"));
            await session.start();
            await waitFor(() => received.length >= 2);
            assert.deepEqual(received[0][0].bytes, [7, 7, 7, 7]);
            session.setSamplingPlan(plan("second"));
            await waitFor(() => received.some((samples) => samples[0].name === "second"));
            const firstNew = received.findIndex((samples) => samples[0].name === "second");
            assert.ok(received.slice(firstNew).every((samples) => samples[0].name === "second"));
            assert.equal(session.capabilities.write, false);
            const read = await session.readOnce([{ name: "read", address: 0x20000000, size: 4 }]);
            assert.equal(read[0].name, "read");
            await assert.rejects(session.writeAndVerify([]), { code: "BACKEND_UNSUPPORTED" });
            assert.equal(errors.length, 0);
        } finally {
            assert.equal(await session.stop(), true);
        }
    });
    await scenario("target cleanup errors survive worker termination and repeated stop calls", async () => {
        const session = new NativeDebugSession({
            samplingBackend: "probe-rs",
            nativeExecutable: process.execPath,
            nativeArgs: [path.join(__dirname, "fixtures", "fake-native-sampler.js")],
            native: { elfSha256: "cleanup-fault" }
        });
        try {
            await session.start();
        } finally {
            for (let i = 0; i < 2; i++)
                await assert.rejects(session.stop(), {
                    code: "PROBE_RS_TARGET_CLEANUP_FAILED",
                    message: "Unable to resume the core",
                    details: { resultUnknown: true, helperExited: true }
                });
        }
    });
    await scenario("a native debug sampling failure crosses the Worker without disconnecting GDB", async () => {
        const degraded = [];
        const disconnects = [];
        const samples = [];
        const session = new NativeDebugSession(
            {
                samplingBackend: "probe-rs",
                nativeExecutable: process.execPath,
                nativeArgs: [path.join(__dirname, "fixtures", "fake-native-sampler.js")],
                native: { elfSha256: "sampling-fault" }
            },
            {
                onSample: (batch) => samples.push(batch),
                onDegraded: (error) => degraded.push(error),
                onDisconnect: (error) => disconnects.push(error)
            }
        );
        const item = { name: "counter", address: 0x20000000, size: 4 };
        const plan = {
            graphItems: [item],
            graphIntervalMs: 10,
            ramSectionRanges: [{ start: 0x20000000, end: 0x20001000 }]
        };
        try {
            assert.equal(session.ready, false);
            await session.start();
            assert.equal(session.ready, true);
            session.setSamplingPlan(plan);
            assert.equal(session.setSamplingEnabled(true), true);
            await waitFor(() => degraded.length === 1);
            assert.equal(degraded[0].code, "PROBE_RS_SAMPLING_FAILED");
            assert.equal(session.samplingEnabled, false);
            assert.equal(session.setSamplingEnabled(true), false);
            assert.deepEqual((await session.readOnce([item]))[0].bytes, [7, 7, 7, 7]);
            session.setSamplingPlan(plan);
            assert.equal(session.setSamplingEnabled(true), true);
            await waitFor(() => samples.length > 0);
            assert.equal(disconnects.length, 0);
        } finally {
            assert.equal(await session.stop(), true);
            assert.equal(session.ready, false);
        }
    });
    await scenario("SamplingSession accepts canonical backendId probe-rs without legacy samplingBackend", async () => {
        const degraded = [];
        const samples = [];
        const session = new NativeDebugSession(
            {
                backendId: "probe-rs",
                nativeExecutable: process.execPath,
                nativeArgs: [path.join(__dirname, "fixtures", "fake-native-sampler.js")],
                native: { elfSha256: "sampling-fault" }
            },
            {
                onSample: (batch) => samples.push(batch),
                onDegraded: (error) => degraded.push(error)
            }
        );
        assert.strictEqual(session.backendId, "probe-rs");
        assert.deepStrictEqual(session.capabilities, {
            read: true,
            runtimeRead: false,
            write: false,
            peripherals: false,
            rtt: false
        });
        const item = { name: "counter", address: 0x20000000, size: 4 };
        const plan = {
            graphItems: [item],
            graphIntervalMs: 10,
            ramSectionRanges: [{ start: 0x20000000, end: 0x20001000 }]
        };
        try {
            await session.start();
            assert.strictEqual(session.nativeDebugCleanupPending, true);
            session.setSamplingPlan(plan);
            assert.strictEqual(session.setSamplingEnabled(true), true);
            await waitFor(() => degraded.length === 1);
            assert.strictEqual(session.setSamplingEnabled(true), false);
            session.setSamplingPlan(plan);
            assert.strictEqual(session.pollingFailed, false);
            assert.strictEqual(session.setSamplingEnabled(true), true);
            await waitFor(() => samples.length > 0);
        } finally {
            assert.strictEqual(await session.stop(), true);
        }
    });
}
main()
    .then(() => console.log("probe-rs Worker integration passed"))
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
