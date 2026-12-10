"use strict";
const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { nativeSamplerFixture } = require("./helpers/native-sampler-fixture");
const { ProbeRsProcess } = require("../src/probeRsProcess");
const { ProbeRsSamplingSession } = require("../src/probeRsSession");
const { readRuntimeObjects } = require("../src/probeRsRuntimeRead");
const ram = [{ start: 0x20000000, end: 0x20001000 }];
const item = { name: "counter", address: 0x20000000, size: 4 };
const input = { graphItems: [item], sidebarItems: [item], graphIntervalMs: 10, unlimited: true, ramSectionRanges: ram };

async function main() {
    await scenario("native runtime retries keep already consumed bytes and read slots", async () => {
        const descriptor = Buffer.alloc(4);
        descriptor.writeUInt32LE(item.address + 8);
        const pointer = {
            ...item,
            runtimeRanges: ram,
            runtimeLayout: {
                root: 0,
                types: [
                    { kind: "pointer", byteSize: 4, target: 1 },
                    { kind: "scalar", byteSize: 4, watchType: "u32" }
                ]
            },
            runtimeSegments: [{ kind: "dereference" }],
            runtimeLeaf: true
        };
        const reads = [];
        const session = {
            clock: new FakeClock(),
            capabilities: { runtimeRead: true },
            _runtimePlans: new WeakMap([
                [
                    pointer,
                    [
                        { address: item.address, size: 4, descriptor: true },
                        { address: item.address + 4, size: 4 }
                    ]
                ]
            ]),
            async readRuntimeRanges(ranges) {
                reads.push(...ranges);
                return ranges.map(({ address, size }) => (address === item.address ? descriptor : Buffer.alloc(size)));
            }
        };
        const budget = { bytes: 0, commands: 0, maxBytes: 12, maxReads: 3, deadline: 2000 };
        const [sample] = await readRuntimeObjects([pointer], 1000, () => {}, budget, session);
        assert.equal(sample.diagnostic.code, "LIVE_READ_BUDGET_EXCEEDED");
        assert.equal(
            reads.reduce((sum, { size }) => sum + size, 0),
            budget.bytes
        );
        assert.equal(reads.length, budget.commands);
        assert.ok(budget.bytes <= budget.maxBytes);
        assert.ok(budget.commands <= budget.maxReads);
    });
    await scenario("only guarded dynamic writes use the helper's verified heap range", async () => {
        const heap = { start: ram[0].end, end: ram[0].end + 0x100 };
        const flash = { start: 0x08000000, end: 0x08001000 };
        const previous = [7, 0, 0, 0];
        const fixture = nativeSamplerFixture({
            onRequest(request, respond) {
                if (request.method === "sampling.start")
                    respond(request.id, {
                        protocol: 1,
                        elfSha256: "digest",
                        ramRanges: ram,
                        runtimeRanges: [...ram, heap, flash],
                        runtimeWriteRanges: [...ram, heap],
                        capabilities: { write: true, guardedWrite: true, runtimeRead: true }
                    });
                else if (request.method === "readRuntime") {
                    assert.deepEqual(request.params, [{ address: heap.start, count: 4 }]);
                    respond(request.id, { t: 1000, bytes: previous });
                } else if (request.method === "writeEpoch") respond(request.id, 3);
                else if (request.method === "writeGuarded") {
                    assert.equal(request.params.address, heap.start);
                    assert.equal(request.params.epoch, 3);
                    assert.deepEqual(request.params.expected, previous);
                    respond(request.id, { written: true, readback: request.params.bytes });
                } else return;
                return false;
            }
        });
        const session = new ProbeRsSamplingSession({ native: { elfSha256: "digest" } }, {}, { spawn: fixture.spawn });
        try {
            await session.start();
            const value = { name: "heap value", address: heap.start, bytes: [8, 0, 0, 0] };
            await assert.rejects(session.writeAndVerify([value]), { code: "LIVE_ADDRESS_NOT_RAM" });
            await assert.rejects(session.writeAndVerify([{ ...value, address: flash.start, runtimeWrite: true }]), {
                code: "LIVE_ADDRESS_NOT_RAM"
            });
            const result = await session.writeAndVerify([{ ...value, runtimeWrite: true }]);
            assert.deepEqual([...result.before[0].bytes], previous);
            assert.deepEqual([...result.after[0].bytes], value.bytes);
            assert.equal(fixture.requests.filter(({ method }) => method === "writeGuarded").length, 1);
        } finally {
            await session.stop();
        }
    });
    await scenario("native Flash reports old helpers consistently during download and F5", async () => {
        for (const [method, error] of [
            ["flash.plan", { code: "PROBE_RS_FLASH_UNSUPPORTED", message: "Native Flash is unavailable for this MCU" }],
            [
                "debug.launch",
                { code: "PROBE_RS_CONNECTION_FAILED", message: "First request must initialize the session" }
            ],
            [
                "debug.launch",
                {
                    code: "PROBE_RS_REQUEST_FAILED",
                    message: "The requested chip 'STM32C593RGT6' was not found in the list of known targets.",
                    details: { flashPhase: "preflight" }
                }
            ]
        ]) {
            const fixture = nativeSamplerFixture({
                onRequest(request, respond) {
                    if (request.method !== method) return;
                    respond(request.id, null, error);
                    return false;
                }
            });
            const helper = new ProbeRsProcess({}, {}, { spawn: fixture.spawn });
            try {
                await assert.rejects(helper.start({}, method), {
                    code: "PROBE_RS_FLASH_HELPER_OLD",
                    i18nKey: "backend.flashHelperOld",
                    details: { flashPhase: "preflight", resultUnknown: false }
                });
            } finally {
                assert.equal(await helper.stop(), true);
            }
        }
        const noAlgoFixture = nativeSamplerFixture({
            onRequest(request, respond) {
                if (request.method !== "flash.plan") return;
                respond(request.id, null, {
                    code: "PROBE_RS_FLASH_NO_ALGORITHM",
                    message: "Target APM32F003F6 does not define a native Flash algorithm"
                });
                return false;
            }
        });
        const noAlgoHelper = new ProbeRsProcess({}, {}, { spawn: noAlgoFixture.spawn });
        try {
            await assert.rejects(noAlgoHelper.start({}, "flash.plan"), {
                code: "PROBE_RS_FLASH_NO_ALGORITHM",
                i18nKey: "backend.flash"
            });
        } finally {
            assert.equal(await noAlgoHelper.stop(), true);
        }
    });
    await scenario("native managed debug starts its shared helper with sampling disabled", async () => {
        const fixture = nativeSamplerFixture({
            onRequest(request, respond) {
                if (request.method !== "debug.start") return;
                respond(request.id, {
                    protocol: 1,
                    elfSha256: "digest",
                    gdbTarget: "127.0.0.1:12345",
                    ramRanges: ram,
                    runtimeRanges: ram,
                    capabilities: { runtimeRead: true, rtt: true }
                });
                return false;
            }
        });
        const session = new ProbeRsSamplingSession(
            {
                mode: "debug",
                native: { elfSha256: "digest", debug: { launch: false, images: [] } }
            },
            {},
            { spawn: fixture.spawn }
        );
        try {
            await session.setSamplingPlan(input);
            assert.equal((await session.start()).gdbTarget, "127.0.0.1:12345");
            assert.equal(session.capabilities.runtimeRead, true);
            assert.equal(session.capabilities.write, false);
            assert.equal(session.samplingEnabled, false);
            assert.equal(session.stats().unlimitedSuppressedReason, "debug");
            assert.equal(fixture.requests.find((request) => request.method === "plan").params.enabled, false);
        } finally {
            assert.equal(await session.stop(), true);
        }
    });
    await scenario(
        "programmed native debug uses a guarded launch request and preserves the preflight phase",
        async () => {
            const fixture = nativeSamplerFixture({
                onRequest(request, respond) {
                    if (request.method !== "debug.launch") return;
                    respond(request.id, null, {
                        code: "PROBE_RS_DEBUG_ELF_MISMATCH",
                        message: "Mismatch before the first erase",
                        details: { flashPhase: "preflight" }
                    });
                    return false;
                }
            });
            const debug = { launch: true, images: [{ file: "snapshot.elf", format: "elf" }] };
            const session = new ProbeRsSamplingSession(
                { mode: "debug", native: { elfSha256: "digest", debug } },
                {},
                { spawn: fixture.spawn }
            );
            try {
                await assert.rejects(session.start(), {
                    code: "PROBE_RS_DEBUG_ELF_MISMATCH",
                    details: { flashPhase: "preflight", nativeTail: "" }
                });
                assert.equal(fixture.requests[0].method, "debug.launch");
                assert.deepEqual(fixture.requests[0].params.debug, debug);
            } finally {
                assert.equal(await session.stop(), true);
            }
        }
    );
    await scenario("native sampling failures degrade debug without stopping its helper", async () => {
        const degraded = [];
        let rejectPlan = false;
        const fixture = nativeSamplerFixture({
            onRequest(request, respond) {
                if (request.method === "debug.start") {
                    respond(request.id, {
                        protocol: 1,
                        elfSha256: "digest",
                        gdbTarget: "127.0.0.1:12345",
                        ramRanges: ram,
                        capabilities: { runtimeRead: true, rtt: true }
                    });
                    return false;
                }
                if (request.method === "plan" && rejectPlan) {
                    rejectPlan = false;
                    respond(request.id, null, { code: "PROBE_RS_REQUEST_FAILED", message: "Address plan rejected" });
                    return false;
                }
            }
        });
        const session = new ProbeRsSamplingSession(
            { mode: "debug", native: { elfSha256: "digest" } },
            { onDegraded: (error) => degraded.push(error), onDisconnect: () => assert.fail("debug disconnected") },
            { spawn: fixture.spawn }
        );
        try {
            await session.start();
            await session.setSamplingPlan(input);
            assert.equal(session.setSamplingEnabled(true), true);
            await session.setSamplingPlan({ ...input, ramSectionRanges: [] });
            assert.equal(degraded.at(-1).code, "LIVE_ADDRESS_NOT_RAM");
            assert.equal(session.samplingEnabled, false);
            assert.equal(session.setSamplingEnabled(true), false);
            await session.setSamplingPlan(input);
            assert.equal(session.setSamplingEnabled(true), true);

            rejectPlan = true;
            await session.setSamplingPlan(input);
            assert.equal(degraded.at(-1).message, "Address plan rejected");
            assert.equal(session.samplingEnabled, false);
            await session.setSamplingPlan(input);
            assert.equal(session.setSamplingEnabled(true), true);
            const old = session.generation - 1;
            const sampleError = {
                event: "samplingError",
                generation: old,
                error: { code: "PROBE_RS_SAMPLING_FAILED" }
            };
            session.client.receive({ value: sampleError });
            assert.equal(session.samplingEnabled, true);
            session.client.receive({ value: { ...sampleError, generation: session.generation } });
            assert.equal(degraded.at(-1).code, "PROBE_RS_SAMPLING_FAILED");
            assert.equal(session.samplingEnabled, false);
            assert.equal(degraded.length, 3);
            assert.equal(
                fixture.requests.some(({ method }) => method === "stop"),
                false
            );
            assert.deepEqual((await session.readOnce([item]))[0].bytes, [7, 7, 7, 7]);
        } finally {
            assert.equal(await session.stop(), true);
        }
    });
    await scenario("native RTT keeps discovery and commands within the current target epoch", async () => {
        let found = false;
        const fixture = nativeSamplerFixture({
            onRequest(request, respond) {
                if (request.method === "sampling.start")
                    respond(request.id, {
                        protocol: 1,
                        elfSha256: "digest",
                        ramRanges: ram,
                        capabilities: { rtt: true }
                    });
                else if (request.method === "rtt") {
                    if (!found) respond(request.id, null, { code: "RTT_CONTROL_BLOCK_NOT_FOUND", message: "missing" });
                    else if (request.params.operation === "poll") respond(request.id, { bytes: [7] });
                    else
                        respond(
                            request.id,
                            request.params.operation === "snapshot"
                                ? { snapshot: { channels: [] } }
                                : { address: item.address }
                        );
                } else return;
                return false;
            }
        });
        const session = new ProbeRsSamplingSession({ native: { elfSha256: "digest" } }, {}, { spawn: fixture.spawn });
        try {
            await session.start();
            const block = { address: item.address, size: 72, exact: true };
            await assert.rejects(session.rttControl({ operation: "start", block }), {
                code: "RTT_CONTROL_BLOCK_NOT_FOUND",
                retryable: true
            });
            found = true;
            await session.rttControl({ operation: "start", block });
            const { snapshot } = await session.rttControl({ operation: "snapshot", block, channels: [0] });
            assert.equal(snapshot.targetEpoch, session.targetEpoch);
            await session.invalidateTarget(true);
            assert.deepEqual(await session.rttControl({ operation: "poll", channel: 0, count: 1 }), { bytes: [7] });
            const afterPause = await session.rttControl({ operation: "snapshot", block, channels: [0] });
            assert(afterPause.snapshot.targetEpoch > snapshot.targetEpoch);
            await assert.rejects(
                session.rttControl({
                    operation: "setMode",
                    block: { ...block, address: block.address + 4 },
                    channel: 0,
                    mode: "skip"
                }),
                { code: "RTT_IDENTITY_CHANGED" }
            );
            await session.invalidateTarget();
            await assert.rejects(session.rttControl({ operation: "send", channel: 0, bytes: [1] }), {
                code: "LIVE_READ_CANCELLED"
            });
            assert.ok(!fixture.requests.some((request) => request.params?.operation === "send"));
        } finally {
            await session.stop();
        }
    });
    await scenario("native session publishes plans and cancels stale results", async () => {
        const clock = new FakeClock();
        const fixture = nativeSamplerFixture({ clock });
        const delivered = [];
        const session = new ProbeRsSamplingSession(
            { clock: { ...clock, monotonicMs: clock.now }, nativeExecutable: "fake", native: { elfSha256: "digest" } },
            { onSample: (...args) => delivered.push(args) },
            { spawn: fixture.spawn }
        );
        await session.setSamplingPlan(input);
        await session.start();
        assert.equal(session.ready, true);
        assert.equal(session.stats().linkSpeedKhz, 1000, "report the helper's acknowledged link speed");
        assert.equal(session.stats().adapterSpeedKhz, 1000, "expose acknowledged link speed to sampling UI");
        assert.equal(session.stats().adaptiveSpeed, null);
        assert.equal(session.capabilities.write, false);
        const message = (generation, t = 1000) => ({
            generation,
            recipe: 3,
            byteCount: 4,
            samples: [{ t, durationMs: 0.5, bytes: Buffer.from([1, 2, 3, 4]) }]
        });
        session.onSamples(message(session.generation - 1));
        assert.equal(delivered.length, 0);
        session.onSamples(message(session.generation));
        session.onSamples(message(session.generation, 1001));
        assert.equal(delivered.length, 2);
        assert.equal(session.stats().actualHz, 1000);
        assert.equal(session.stats().bytesPerSecond, 4000);
        assert.equal(session.stats().p95DurationMs, 0.5);
        assert.equal(session.stats().unlimitedActive, true);
        session.setHostHold(true);
        await clock.advance(20);
        assert.equal(session.stats().limitedBy, "host");
        assert.equal(session.stats().hostHoldMs, 20);
        session.setHostHold(false);
        session.setHostHold(false);
        session.setPauseReason("archive_backpressure");
        assert.equal(session.stats().pauseReason, "archive_backpressure");
        const values = await session.readOnce([item]);
        assert.deepEqual(values[0].bytes, [7, 7, 7, 7]);
        await session.waitForIdle();
        await session.invalidateTarget();
        await session.setIntervalMs(20);
        session.setSamplingEnabled(false);
        session.onSamples(message(session.generation));
        assert.equal(delivered.length, 2);
        session.setSamplingEnabled(true);
        await session.setWatch([item], ram);
        for (const method of ["writeAndVerify", "rttControl"])
            await assert.rejects(session[method](), { code: "BACKEND_UNSUPPORTED" });
        await assert.rejects(session.peripheralTransaction(), { code: "PERIPHERAL_ACCESS_UNSUPPORTED" });
        assert.equal(await session.stop(), true);
        assert.equal(await session.waitForExit(), true);
        await assert.rejects(session.readOnce([item]));
        await assert.rejects(session.start());
        assert.equal(session.setSamplingEnabled(true), false);
        assert.ok(fixture.requests.some((request) => request.method === "hold"));
    });
    await scenario("old helpers reject passive operations before opening a debug session", async () => {
        for (const method of ["sampling.start", "chip.readPassive"]) {
            const fixture = nativeSamplerFixture({
                onRequest(request, respond) {
                    if (request.method !== method) return;
                    respond(request.id, null, {
                        code: "PROBE_RS_CONNECTION_FAILED",
                        message: "First request must initialize the session"
                    });
                    return false;
                }
            });
            const client = new ProbeRsProcess({}, {}, { spawn: fixture.spawn });
            await assert.rejects(client.start({}, method), { code: "PROBE_RS_PASSIVE_HELPER_OLD" });
            await client.stop();
            assert.deepEqual(
                fixture.requests.map(({ method }) => method),
                [method, "stop"]
            );
        }
    });
    await scenario("debug cleanup refusal survives a confirmed helper exit", async () => {
        const fixture = nativeSamplerFixture({
            onRequest(request, respond) {
                if (request.method === "debug.start") respond(request.id, { gdbTarget: "127.0.0.1:12345" });
                else if (request.method === "stop")
                    respond(request.id, null, {
                        code: "PROBE_RS_REQUEST_FAILED",
                        message: "Unable to resume the core"
                    });
                else return;
                return false;
            }
        });
        const client = new ProbeRsProcess({}, {}, { spawn: fixture.spawn });
        await client.start({}, "debug.start");
        for (let i = 0; i < 2; i++)
            await assert.rejects(client.stop(), {
                message: "Unable to resume the core",
                code: "PROBE_RS_TARGET_CLEANUP_FAILED",
                details: { helperExited: true, resultUnknown: true }
            });
        assert.equal(await client.waitForExit(), true);
    });
    await scenario("multi-image failure keeps the bounded, verified prefix across IPC", async () => {
        const details = {
            flashPhase: "verify",
            verifiedBytes: 128,
            reset: false,
            resultUnknown: true,
            imageResults: [
                { index: 0, state: "verified" },
                { index: 1, state: "unknown" }
            ]
        };
        const fixture = nativeSamplerFixture({
            onRequest(request, respond) {
                if (request.method !== "debug.launch") return;
                respond(request.id, null, { code: "PROBE_RS_FLASH_RESULT_UNKNOWN", message: "Read failed", details });
                return false;
            }
        });
        const client = new ProbeRsProcess({}, {}, { spawn: fixture.spawn });
        await assert.rejects(client.start({}, "debug.launch"), { details: { nativeTail: "", ...details } });
        assert.deepEqual(
            client.error({
                details: { verifiedBytes: -1, flashPhase: "?", imageResults: Array(33).fill({}), reset: {} }
            }).details,
            { nativeTail: "" }
        );
        await client.stop();
    });
    await scenario("missed deadlines belong to the current native plan", async () => {
        const fixture = nativeSamplerFixture();
        const session = new ProbeRsSamplingSession({ native: { elfSha256: "digest" } }, {}, { spawn: fixture.spawn });
        await session.start();
        const update = (generation, missedDeadlines) =>
            session.client.receive({ type: "control", value: { event: "samplingStats", generation, missedDeadlines } });
        update(session.generation, 8);
        update(session.generation, 3);
        assert.equal(session.stats().missedDeadlines, 8);
        const previous = session.generation;
        await session.setSamplingPlan(input);
        update(previous, 100);
        assert.equal(session.stats().missedDeadlines, 0);
        await session.stop();
    });
    await scenario("timeouts reject pending work and retain unconfirmed process ownership", async () => {
        const clock = new FakeClock();
        const fixture = nativeSamplerFixture({
            clock,
            exitOnStop: false,
            onRequest: (request) => (request.method === "sampling.start" ? undefined : false)
        });
        const failures = [];
        const process = new ProbeRsProcess(
            { clock, nativeExecutable: "fake" },
            { onFailure: (error) => failures.push(error) },
            { spawn: fixture.spawn }
        );
        await process.start({ elfSha256: "a" });
        const read = process.request("read", [], 10);
        const rejected = assert.rejects(read, { code: "PROBE_RS_TIMEOUT" });
        await clock.advance(10);
        await rejected;
        assert.equal(failures.length, 1);
        const stopping = process.stop(10);
        await clock.advance(20);
        assert.equal(await stopping, false);
        assert.equal(fixture.child.killed, true);
        fixture.close();
        assert.equal(await process.stop(), true);
    });
    await scenario("native word writes verify in RAM and never resend a rejected acknowledgment", async () => {
        let bytes = [7, 7, 7, 7];
        let acknowledge = true;
        const fixture = nativeSamplerFixture({
            onRequest(request, respond) {
                if (request.method === "sampling.start")
                    respond(request.id, {
                        protocol: 1,
                        elfSha256: "digest",
                        ramRanges: ram,
                        capabilities: { write: true }
                    });
                else if (request.method === "read") respond(request.id, { bytes, t: 1000 });
                else if (request.method === "writeWord") {
                    bytes = request.params.bytes;
                    respond(request.id, acknowledge);
                } else return;
                return false;
            }
        });
        const session = new ProbeRsSamplingSession({ native: { elfSha256: "digest" } }, {}, { spawn: fixture.spawn });
        try {
            await session.start();
            const write = { name: item.name, address: item.address, bytes: [1, 2, 3, 4] };
            const writes = () => fixture.requests.filter((request) => request.method === "writeWord");
            const result = await session.writeAndVerify([write]);
            assert.deepEqual(result.before[0].bytes, [7, 7, 7, 7]);
            assert.deepEqual(result.after[0].bytes, write.bytes);
            assert.equal(result.halted, false);
            await assert.rejects(session.writeAndVerify([write, { ...write, address: ram[0].end }]), {
                code: "LIVE_ADDRESS_NOT_RAM"
            });
            await assert.rejects(session.writeAndVerify([{ ...write, runtimeWrite: true }]), {
                code: "BACKEND_UNSUPPORTED"
            });
            const guard = new Int32Array(new SharedArrayBuffer(4));
            Atomics.store(guard, 0, 1);
            await assert.rejects(session.writeAndVerify([write], 5000, [], undefined, guard), {
                code: "SIDEBAR_WRITE_CANCELLED"
            });
            assert.equal(writes().length, 1);
            acknowledge = false;
            await assert.rejects(session.writeAndVerify([write]), (error) => {
                assert.equal(error.details.resultUnknown, true);
                assert.equal(error.details.written, null);
                return true;
            });
            assert.equal(writes().length, 2);
        } finally {
            assert.equal(await session.stop(), true);
        }
    });
    await scenario("Guarded native member writes send the original value and descriptor in one request", async () => {
        let value = [4, 5];
        let moved = false;
        const checks = [{ address: item.address + 8, bytes: [1, 2, 3, 4] }];
        const fixture = nativeSamplerFixture({
            onRequest(request, respond) {
                if (request.method === "sampling.start")
                    respond(request.id, {
                        protocol: 1,
                        elfSha256: "digest",
                        ramRanges: ram,
                        runtimeRanges: ram,
                        capabilities: { write: true, guardedWrite: true }
                    });
                else if (request.method === "read")
                    respond(request.id, {
                        bytes: Array.from({ length: request.params[0].count }, (_, i) => value[i] ?? 0),
                        t: 1000
                    });
                else if (request.method === "readRuntime") respond(request.id, { bytes: checks[0].bytes, t: 1000 });
                else if (request.method === "writeEpoch") respond(request.id, 2);
                else if (request.method === "writeGuarded") {
                    assert.deepEqual(request.params, {
                        address: item.address,
                        bytes: [1, 2],
                        expected: value,
                        checks,
                        epoch: 2
                    });
                    if (!moved) value = request.params.bytes;
                    respond(request.id, { written: !moved, readback: !moved ? value : null });
                } else return;
                return false;
            }
        });
        const session = new ProbeRsSamplingSession({ native: { elfSha256: "digest" } }, {}, { spawn: fixture.spawn });
        try {
            await session.start();
            const write = { name: item.name, address: item.address, bytes: [1, 2], runtimeWrite: true };
            const result = await session.writeAndVerify([write], 5000, checks);
            assert.deepEqual(result.after[0].bytes, [1, 2]);
            moved = true;
            await assert.rejects(
                session.writeAndVerify([write], 5000, checks),
                (error) =>
                    error.code === "WRITE_TARGET_CHANGED" &&
                    error.details.written === false &&
                    error.details.resultUnknown === false
            );
            assert.equal(fixture.requests.filter(({ method }) => method === "writeGuarded").length, 2);
        } finally {
            assert.equal(await session.stop(), true);
        }
    });
    await scenario("native runtime reads follow verified pointers alongside the static sampling recipe", async () => {
        const clock = new FakeClock();
        const flash = { start: 0x08000000, end: 0x08001000 };
        const runtimeRanges = [...ram, flash];
        const pointer = {
            ...item,
            name: "pointer",
            address: item.address + 4,
            runtimeRanges,
            runtimeLayout: {
                root: 0,
                types: [
                    { kind: "pointer", typeName: "int *", byteSize: 4, pointerTarget: "data", target: 1 },
                    { kind: "scalar", typeName: "int", byteSize: 4, watchType: "i32" }
                ]
            }
        };
        const descriptor = Buffer.alloc(4);
        descriptor.writeUInt32LE(flash.start);
        const vectorAddress = item.address + 0x100;
        const vectorStorage = item.address + 0x200;
        const vector = {
            ...item,
            name: "vector[1]",
            address: vectorAddress,
            size: 12,
            runtimeRanges,
            runtimeSegments: [{ kind: "index", index: 1 }],
            runtimeLayout: {
                root: 2,
                types: [
                    pointer.runtimeLayout.types[1],
                    { kind: "pointer", target: 0, byteSize: 4 },
                    {
                        kind: "class",
                        byteSize: 12,
                        typeName: "std::vector<int>",
                        stl: "vector",
                        args: [0],
                        fields: ["_M_start", "_M_finish", "_M_end_of_storage"].map((name, index) => ({
                            name,
                            offset: index * 4,
                            type: 1
                        }))
                    }
                ]
            }
        };
        const memory = Buffer.alloc(ram[0].end - ram[0].start);
        descriptor.copy(memory, pointer.address - ram[0].start);
        memory.writeUInt32LE(vectorStorage, vectorAddress - ram[0].start);
        memory.writeUInt32LE(vectorStorage + 8, vectorAddress - ram[0].start + 4);
        memory.writeUInt32LE(vectorStorage + 8, vectorAddress - ram[0].start + 8);
        memory.writeInt32LE(17, vectorStorage - ram[0].start + 4);
        const fixture = nativeSamplerFixture({
            clock,
            onRequest(request, respond) {
                if (request.method === "sampling.start")
                    respond(request.id, {
                        protocol: 1,
                        elfSha256: "digest",
                        ramRanges: ram,
                        runtimeRanges,
                        capabilities: { runtimeRead: true }
                    });
                else if (request.method === "readRuntime") {
                    const bytes = request.params.flatMap(({ address, count }) =>
                        address === flash.start
                            ? [42, 0, 0, 0]
                            : Array.from(memory.subarray(address - ram[0].start, address - ram[0].start + count))
                    );
                    respond(request.id, { bytes, t: clock.now() });
                } else return;
                return false;
            }
        });
        const delivered = [];
        const session = new ProbeRsSamplingSession(
            { clock: { ...clock, monotonicMs: clock.now, sampleNow: clock.now }, native: { elfSha256: "digest" } },
            { onSample: (samples) => delivered.push(...samples) },
            { spawn: fixture.spawn }
        );
        const sampleRuntime = session.sampleRuntime.bind(session);
        let sampling;
        session.sampleRuntime = () => (sampling = sampleRuntime());
        try {
            await session.setSamplingPlan({ ...input, graphItems: [item, pointer] });
            await session.start();
            assert.deepStrictEqual(fixture.requests.find(({ method }) => method === "plan").params.recipes[1], [
                { address: item.address, count: 4 }
            ]);
            const [fixed, runtime, container] = await session.readOnce([item, pointer, vector]);
            assert.deepStrictEqual(fixed.bytes, [7, 7, 7, 7]);
            assert.equal(runtime.runtimeTree.pointerValue, flash.start);
            assert.equal(runtime.runtimeTree.members[0].value, 42);
            assert.equal(container.runtimeTree.value, 17);
            await clock.advance(1);
            await sampling;
            assert.equal(delivered.filter(({ name }) => name === pointer.name).length, 1);
            await clock.advance(48);
            assert.equal(delivered.length, 1);
            session.setHostHold(true);
            await clock.advance(100);
            assert.equal(delivered.length, 1);
            session.setHostHold(false);
            await clock.advance(1);
            await sampling;
            assert.equal(delivered.length, 2);
            await assert.rejects(session.readRuntimeRanges([{ address: 0x40000000, size: 4 }], clock.now() + 100), {
                code: "LIVE_ADDRESS_NOT_RAM"
            });
            await session.setSamplingPlan({ ...input, graphItems: [pointer], sidebarItems: [] });
            assert.equal(session.stats().unlimitedSuppressedReason, "runtime");
            await session.setSamplingPlan(input);
            await clock.advance(100);
            assert.equal(delivered.length, 2);
        } finally {
            await session.stop();
        }
    });
    await scenario("native peripheral requests use exact widths and do not retry an uncertain write", async () => {
        const base = 0x40000000;
        let writeResult = { changed: true };
        const requests = [];
        const session = new ProbeRsSamplingSession({ native: { elfSha256: "digest" } });
        session.capabilities = { ...session.capabilities, peripherals: true };
        session.client.request = async (method, params) => {
            requests.push({ method, params });
            if (method === "peripheralRead") return [1, 2, 3, 4, 5, 6, 7];
            return writeResult;
        };
        const reads = [
            { address: base, size: 1 },
            { address: base + 2, size: 2 },
            { address: base + 4, size: 4 }
        ];
        assert.deepStrictEqual((await session.peripheralTransaction({ reads })).reads, [[1], [2, 3], [4, 5, 6, 7]]);
        assert.deepStrictEqual(requests[0], {
            method: "peripheralRead",
            params: reads.map(({ address, size }) => ({ address, count: size }))
        });
        for (const range of [
            { address: 0x20000000, size: 4 },
            { address: base + 1, size: 2 },
            { address: base, size: 8 }
        ])
            await assert.rejects(session.peripheralTransaction({ reads: [range] }), {
                code: "PERIPHERAL_ACCESS_UNSUPPORTED"
            });
        const write = { address: base, size: 1, bytes: [2], expected: [1] };
        await assert.rejects(session.peripheralTransaction({ writes: [write] }), { code: "PERIPHERAL_VALUE_CHANGED" });
        assert.deepStrictEqual(requests[1].params, { range: { address: base, count: 1 }, bytes: [2], expected: [1] });
        writeResult = null;
        await assert.rejects(
            session.peripheralTransaction({ writes: [write] }),
            (error) => error.details?.resultUnknown === true
        );
        writeResult = { bytesWritten: 1, readBack: [2] };
        assert.deepStrictEqual((await session.peripheralTransaction({ writes: [write] })).writes, [writeResult]);
        assert.equal(requests.length, 4);
    });
    await scenario("native peripheral preflight rejection confirms a write did not start", async () => {
        const fixture = nativeSamplerFixture({
            onRequest(request, respond) {
                if (request.method === "sampling.start") {
                    respond(request.id, {
                        protocol: 1,
                        elfSha256: "digest",
                        ramRanges: ram,
                        capabilities: { peripherals: true }
                    });
                    return false;
                }
                if (request.method === "peripheralWrite") {
                    respond(request.id, null, {
                        code: "PROBE_RS_REQUEST_FAILED",
                        message: "Target is not running",
                        details: { resultUnknown: false }
                    });
                    return false;
                }
            }
        });
        const session = new ProbeRsSamplingSession({ native: { elfSha256: "digest" } }, {}, { spawn: fixture.spawn });
        try {
            await session.start();
            const write = { address: 0x40000000, size: 2, bytes: [2, 0], expected: [1, 0] };
            await assert.rejects(session.peripheralTransaction({ endian: "little", writes: [write] }), {
                message: "Target is not running",
                details: { resultUnknown: false, nativeTail: "" }
            });
            assert.equal(fixture.requests.filter(({ method }) => method === "peripheralWrite").length, 1);
        } finally {
            await session.stop();
        }
    });
    await scenario("invalid static ranges and malformed child output stop the session", async () => {
        const clock = new FakeClock();
        const fixture = nativeSamplerFixture({ clock });
        const failures = [];
        const session = new ProbeRsSamplingSession(
            { clock, native: { elfSha256: "x" } },
            { onDisconnect: (error) => failures.push(error) },
            { spawn: fixture.spawn }
        );
        await session.start();
        assert.throws(
            () => session.setSamplingPlan({ ...input, graphItems: [{ ...item, address: 0x40000000 }] }),
            /RAM/
        );
        assert.equal(failures.length, 1);
        assert.equal(session.connectionFailed, true);
        await session.stop();
        const badFixture = nativeSamplerFixture({ clock });
        const bad = new ProbeRsProcess({ clock }, {}, { spawn: badFixture.spawn });
        await bad.start({ elfSha256: "x" });
        badFixture.child.stdout.write(Buffer.from([255, 255, 255, 255]));
        assert.equal(bad.failed.code, "PROBE_RS_PROTOCOL_ERROR");
        await bad.stop();
    });
    await scenario(
        "standalone readRanges allow verified Flash constants and runtime reads reuse scatter plans",
        async () => {
            const clock = new FakeClock();
            const flash = { start: 0x08000000, end: 0x08001000 };
            const heap = { start: 0x20001000, end: 0x20020000 };
            const runtimeRanges = [...ram, heap, flash];
            const readRanges = [...ram, flash];
            let runtimeReadCalls = 0;
            const descriptor = Buffer.alloc(4);
            descriptor.writeUInt32LE(heap.start + 0x100);
            const heapVal = Buffer.alloc(4);
            heapVal.writeUInt32LE(0x12345678);
            const fixture = nativeSamplerFixture({
                clock,
                onRequest(request, respond) {
                    if (request.method === "sampling.start") {
                        respond(request.id, {
                            protocol: 1,
                            elfSha256: "digest",
                            ramRanges: ram,
                            readRanges,
                            runtimeRanges,
                            capabilities: { runtimeRead: true }
                        });
                        return false;
                    }
                    if (request.method === "read") {
                        respond(request.id, { bytes: [42, 0, 0, 0], t: clock.now() });
                        return false;
                    }
                    if (request.method === "readRuntime") {
                        runtimeReadCalls++;
                        const out = [];
                        for (const range of request.params) {
                            const buf = range.address === ram[0].start ? descriptor : heapVal;
                            out.push(...buf.subarray(0, range.count));
                        }
                        respond(request.id, { bytes: out, t: clock.now() });
                        return false;
                    }
                }
            });
            const session = new ProbeRsSamplingSession(
                { clock, native: { elfSha256: "digest" } },
                {},
                { spawn: fixture.spawn }
            );
            try {
                await session.start();
                const flashConst = { name: "g_flashMode", address: flash.start + 0x10, size: 4 };
                const [flashSample] = await session.readOnce([flashConst]);
                assert.deepEqual(flashSample.bytes, [42, 0, 0, 0]);
                const ptrItem = {
                    name: "heapPtr",
                    address: ram[0].start,
                    size: 4,
                    runtimeRanges,
                    runtimeLayout: {
                        root: 0,
                        types: [
                            { kind: "pointer", byteSize: 4, target: 1 },
                            { kind: "scalar", byteSize: 4, watchType: "u32", typeName: "uint32_t" }
                        ]
                    },
                    runtimeExpanded: [""]
                };
                const first = await session.readOnce([ptrItem]);
                assert.equal(first[0].runtimeTree.pointerValue, heap.start + 0x100);
                assert.equal(first[0].runtimeTree.members[0].value, 0x12345678);
                const callsAfterFirst = runtimeReadCalls;
                const second = await session.readOnce([ptrItem]);
                assert.equal(second[0].runtimeTree.members[0].value, 0x12345678);
                // Second read prefetches both blocks in 1 readRuntime call + 1 descriptor verify call (2 <= callsAfterFirst).
                assert.ok(runtimeReadCalls - callsAfterFirst <= 2);
            } finally {
                await session.stop();
            }
        }
    );
    await scenario(
        "probe-rs shifts sample timestamps forward after a wall-clock jump while rejecting backward native time",
        async () => {
            const clock = new FakeClock(1_700_000_000_000);
            let wallOffset = 0;
            const skewedClock = {
                ...clock,
                now: () => clock.now() + wallOffset,
                monotonicMs: () => clock.now(),
                sampleNow: () => clock.now() + wallOffset
            };
            const fixture = nativeSamplerFixture({ clock: skewedClock });
            const delivered = [];
            const disconnects = [];
            const session = new ProbeRsSamplingSession(
                { clock: skewedClock, nativeExecutable: "fake", native: { elfSha256: "digest" } },
                {
                    onSample: (_samples, t) => delivered.push(t),
                    onDisconnect: (error) => disconnects.push(error)
                },
                { spawn: fixture.spawn }
            );
            await session.setSamplingPlan(input);
            await session.start();
            try {
                const msg = (t) => ({
                    generation: session.generation,
                    recipe: 3,
                    byteCount: 4,
                    samples: [{ t, durationMs: 0.5, bytes: Buffer.from([1, 2, 3, 4]) }]
                });
                const baseT = clock.now();
                session.onSamples(msg(baseT));
                // Simulate 30s OS sleep / NTP forward jump while helper's monotonic clock stays continuous.
                wallOffset = 30_000;
                session.onSamples(msg(baseT + 10));
                assert.strictEqual(delivered[0], baseT);
                assert.strictEqual(delivered[1], baseT + 30_010);
                // Raw native timestamps moving backwards still fail the session.
                session.onSamples(msg(baseT + 5));
                assert.strictEqual(disconnects.length, 1);
                assert.match(disconnects[0].message, /Native time moved backwards/);
            } finally {
                await session.stop();
            }
        }
    );
}
main()
    .then(() => console.log("probe-rs session tests passed"))
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
