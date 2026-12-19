"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { fakeXrDap } = require("./helpers/fake-xrdap");
const { waitFor } = require("./helpers/wait");
const { XrDapSamplingSession } = require("../src/xrdapSession");
const { hasMissingTick } = require("../src/xrdapFrames");
const { run: runWorker } = require("../src/samplingWorker");
const elfSymbols = require("../src/elfSymbols");
const { buildChartHistoryItems, LiveWatchService } = require("../src/services/liveWatchService");
const { SamplingArchive } = require("../src/services/samplingArchive");
const { decodeRecords } = require("../src/services/samplingArchiveFormat");

function packTestFrames(frames, itemCount) {
    const stride = 32 + 8 * itemCount;
    const buf = Buffer.alloc(frames.length * stride);
    for (let f = 0; f < frames.length; f++) {
        const off = f * stride;
        const frame = frames[f];
        buf.writeBigUInt64LE(BigInt(frame.tick), off);
        buf.writeBigUInt64LE(BigInt(frame.probeUs), off + 8);
        buf.writeBigInt64LE(BigInt(frame.hostUnixUs), off + 16);
        buf.writeUInt32LE(frame.presentBitmap >>> 0, off + 24);
        buf.writeUInt32LE(frame.failBitmap >>> 0, off + 28);
        for (let i = 0; i < itemCount; i++) {
            buf.writeBigUInt64LE(BigInt(frame.values[i] ?? 0), off + 32 + i * 8);
        }
    }
    return buf;
}

async function testSessionLifecycleAndDrain() {
    const clock = new FakeClock();
    let inFlight = 0;
    let maxInFlight = 0;
    const calls = [];
    const pollResponses = [
        {
            frames: [
                {
                    tick: 0,
                    probeUs: 1000,
                    hostUnixUs: 1_700_000_000_000_000n,
                    presentBitmap: 3,
                    failBitmap: 0,
                    values: [10, 20]
                },
                {
                    tick: 1,
                    probeUs: 1200,
                    hostUnixUs: 1_700_000_000_000_200n,
                    presentBitmap: 3,
                    failBitmap: 0,
                    values: [11, 21]
                }
            ],
            meta: {
                writtenFrames: 2,
                pendingFrames: 0,
                remainingBytes: 0,
                dropped: 0,
                skipped: 1,
                ringBytes: 4096,
                suggestedWaitMs: 5,
                samplingOnProbe: true
            }
        },
        {
            frames: [
                {
                    tick: 2,
                    probeUs: 1400,
                    hostUnixUs: 1_700_000_000_000_100n,
                    presentBitmap: 3,
                    failBitmap: 0,
                    values: [12, 22]
                }
            ],
            meta: {
                writtenFrames: 1,
                pendingFrames: 0,
                remainingBytes: 0,
                dropped: 2,
                skipped: 3,
                failedValues: 4,
                ringBytes: 4096,
                suggestedWaitMs: 5,
                samplingOnProbe: false
            }
        }
    ];
    let pollIdx = 0;

    const enter = async (name) => {
        calls.push(name);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        inFlight--;
    };

    const native = {
        available: true,
        async open(spec) {
            await enter(`open:${spec}`);
            return { handle: 1 };
        },
        async connectSwd() {
            await enter("connectSwd");
            return 0x2ba01477;
        },
        async info() {
            await enter("info");
            return { version: 2, features: 0x7f, maxItems: 32, maxDepth: 8, ringBytes: 4096, packetSize: 1024 };
        },
        async readStatic(_h, items) {
            await enter("readStatic");
            return items.map((it) => ({
                id: it.id,
                status: 0,
                value: it.addr === 0xe000ed00 ? 0x410fc241 : 0x12345678
            }));
        },
        async subStart() {
            await enter("subStart");
        },
        async subPoll(_h, outBuf) {
            await enter("subPoll");
            const next = pollResponses[Math.min(pollIdx++, pollResponses.length - 1)];
            const packed = packTestFrames(next.frames, 2);
            packed.copy(outBuf);
            return next.meta;
        },
        async subStop() {
            await enter("subStop");
        },
        async close() {
            await enter("close");
        }
    };

    const emitted = [];
    const gaps = [];
    const identities = [];
    let confirmed = false;

    const session = new XrDapSamplingSession(
        {
            spec: "usb:XRobot-XRDAP-AABB",
            clockHz: 8_000_000,
            target: "target/stm32f4x.cfg",
            xrdapMemoryAp: 0,
            targetCheck: { checkId: "chk1", expected: { cpuid: "410FC241" } },
            unlimitedPeriodUs: 200,
            native,
            clock
        },
        {
            onTargetIdentity: (id, ident) => identities.push({ id, ident }),
            onConnectionConfirmed: () => {
                confirmed = true;
            },
            onSampleFrames: (frames, consumers) => emitted.push({ frames, consumers }),
            onSampleGap: (gap) => gaps.push(gap)
        }
    );

    session.setSamplingPlan({
        graphItems: [{ name: "a", address: 0x20000000, size: 4 }],
        sidebarItems: [{ name: "b", address: 0x20000004, size: 2 }],
        graphIntervalMs: 1,
        unlimited: true
    });
    await session.start();
    assert.strictEqual(confirmed, true);
    assert.strictEqual(identities.length, 1);
    assert.strictEqual(identities[0].ident.cpuid, "410FC241");

    session.setSamplingEnabled(true);
    await clock.advance(2);
    assert.strictEqual(emitted.length, 1);
    assert.strictEqual(emitted[0].frames.length, 2);
    assert.strictEqual(emitted[0].consumers.sidebarNames.includes("b"), true);

    const stopPromise = session.stop();
    await clock.advance(10);
    assert.strictEqual(await stopPromise, true);
    assert.strictEqual(emitted.length, 2);
    // Clamped monotonic even though frame 2 had a smaller hostUnixUs
    assert.ok(emitted[1].frames[0].t > emitted[0].frames[1].t);
    assert.strictEqual(gaps.length, 1);
    assert.strictEqual(gaps[0].droppedFrames, 2);
    assert.strictEqual(session.stats().missedDeadlines, 3);
    assert.strictEqual(session.stats().xrdapFailedValues, 4);
    assert.strictEqual(maxInFlight, 1);
    assert.strictEqual(calls.includes("subStop"), true);
    assert.strictEqual(calls[calls.length - 1], "close");
}

function subStartStatusError(command, status) {
    const text =
        status === 0x04
            ? `命令 0x${command.toString(16).toUpperCase()} 返回状态 0x04：没有连接目标（这次会话还没有 DAP_Connect，或读 AP 的 CSW 失败）`
            : `命令 0x${command.toString(16).toUpperCase()} 返回状态 0x${status.toString(16).toUpperCase()}：当前状态不允许`;
    return Object.assign(new Error(text), { code: "XRDAP_STATUS", rc: -5, command, status });
}

function createSubStartNative(handler) {
    const connects = [];
    const calls = [];
    const native = {
        available: true,
        async open() {
            calls.push("open");
            return { handle: 1 };
        },
        async connectSwd(_handle, clockHz) {
            connects.push(clockHz);
            calls.push(`connect:${clockHz}`);
            return 0x2ba01477;
        },
        async info() {
            calls.push("info");
            return { version: 2, features: 0x7f, maxItems: 32, maxDepth: 8, ringBytes: 4096, packetSize: 1024 };
        },
        async readStatic(_handle, items) {
            calls.push("readStatic");
            return items.map((item) => ({ id: item.id, status: 0, value: 0 }));
        },
        async subStart(handle, periodUs, dropNewOnFull, items) {
            calls.push("subStart");
            return handler(handle, periodUs, dropNewOnFull, items);
        },
        async subPoll() {
            calls.push("subPoll");
            return {
                writtenFrames: 0,
                pendingFrames: 0,
                remainingBytes: 0,
                dropped: 0,
                skipped: 0,
                ringBytes: 4096,
                suggestedWaitMs: 5,
                samplingOnProbe: false
            };
        },
        async subStop() {
            calls.push("subStop");
        },
        async close() {
            calls.push("close");
        }
    };
    return { native, connects, calls };
}

async function testCompositeFrameSampling() {
    const clock = new FakeClock();
    const batches = [];
    const composite = { name: "pair", address: 0x20000000, size: 16, isComposite: true };
    const counter = { name: "counter", address: 0x20000010, size: 4 };
    const { native } = createSubStartNative((_handle, _period, _drop, items) => {
        assert.deepStrictEqual(
            items.map(({ name, size, div }) => [name, size, div]),
            [
                ["pair", 8, 1],
                ["pair", 8, 1],
                ["counter", 4, 1]
            ]
        );
    });
    const poll = native.subPoll;
    native.subPoll = async (_handle, buffer) => {
        const frames = [
            { presentBitmap: 0b111, failBitmap: 0, values: [0x0807060504030201n, 0x100f0e0d0c0b0a09n, 20] },
            { presentBitmap: 0b100, failBitmap: 0, values: [0, 0, 21] },
            { presentBitmap: 0b110, failBitmap: 0, values: [0, 101, 22] },
            { presentBitmap: 0b101, failBitmap: 0, values: [102, 0, 23] },
            { presentBitmap: 0b111, failBitmap: 0b010, values: [103, 104, 24] },
            { presentBitmap: 0b111, failBitmap: 0, values: [105, 106, 25] }
        ].map((frame, tick) => ({
            ...frame,
            tick,
            probeUs: tick * 1000,
            hostUnixUs: 1_700_000_000_000_000 + tick * 1000
        }));
        packTestFrames(frames, 3).copy(buffer);
        return { ...(await poll()), writtenFrames: frames.length, samplingOnProbe: true };
    };
    const session = new XrDapSamplingSession(
        { native, clock, xrdapMemoryAp: 0 },
        { onSampleFrames: (frames, consumers) => batches.push({ frames, consumers }) }
    );
    session.setSamplingPlan({ graphItems: [counter, composite], sidebarItems: [composite], graphIntervalMs: 1 });
    session.setSamplingEnabled(true);
    await session.start();
    await clock.advance(1);
    assert.strictEqual(batches.length, 1);
    const [{ frames, consumers }] = batches;
    assert.deepStrictEqual(consumers, { graphNames: ["counter", "pair"], sidebarNames: ["pair"] });
    assert.deepStrictEqual(
        frames.map(({ samples }) => samples.find(({ name }) => name === "counter").bytes.readUInt32LE(0)),
        [20, 21, 22, 23, 24, 25]
    );
    assert.deepStrictEqual(
        frames.map(({ samples }) =>
            samples.filter(({ name }) => name === "pair").map(({ bytes }) => bytes?.toString("hex") ?? null)
        ),
        [["0102030405060708090a0b0c0d0e0f10"], [], [null], [null], [null], ["69000000000000006a00000000000000"]]
    );
    assert.ok(frames.slice(2, 5).every(({ samples }) => samples.find(({ name }) => name === "pair")?.failed));
    assert.strictEqual(session.stats().xrdapFailedReads, 1, "only the failed native read counts in probe statistics");

    const layout = {
        kind: "struct",
        byteSize: 16,
        members: [
            { name: "x", offset: 0, byteSize: 4, watchType: "u32" },
            { name: "y", offset: 8, byteSize: 4, watchType: "u32" }
        ]
    };
    const historyItems = buildChartHistoryItems([{ ...composite, compositeLayout: layout }], elfSymbols);
    const service = new LiveWatchService(elfSymbols);
    const [{ samples, t }] = frames;
    const decoded = service.decodeConsumerSamples(samples, t, null, new Map([["pair", { ...composite, layout }]]));
    assert.deepStrictEqual(
        decoded.compositeSamples[0].tree.members.map(({ value }) => value),
        [0x04030201, 0x0c0b0a09]
    );
    assert.deepStrictEqual(
        service.decodeHistorySamples(samples, t, historyItems).map(({ name, value }) => [name, value]),
        [
            ["pair.x", 0x04030201],
            ["pair.y", 0x0c0b0a09]
        ]
    );
    await session.stop({ discardPending: true });
}

async function testCapabilityLimitedSampling() {
    const base = 0x20000000;
    const clock = new FakeClock();
    const device = fakeXrDap({ features: 7, maxItems: 16 });
    const batches = [];
    const staticItems = Array.from({ length: 17 }, (_, index) => ({
        name: "value" + index,
        address: base + 8 * index,
        size: 8
    }));
    const dynamic = {
        name: "dynamic",
        address: base + 0x200,
        size: 4,
        runtimeLayout: { root: 0, types: [{ kind: "scalar", byteSize: 4, watchType: "u32" }] },
        runtimeRanges: [{ start: base, end: base + 0x300 }]
    };
    device.word(dynamic.address, 77);
    const session = new XrDapSamplingSession(
        { clock, native: device.probe, xrdapMemoryAp: 2 },
        {
            onSampleFrames: (frames) => batches.push(...frames)
        }
    );
    session.setSamplingPlan({ graphItems: [...staticItems, dynamic], graphIntervalMs: 1 });
    session.setSamplingEnabled(true);
    await session.start();
    assert.strictEqual(device.subscriptions.length, 1);
    const { items } = device.subscriptions[0];
    assert.strictEqual(items.length, 16);
    assert.ok(items.every(({ size, ap }) => size === 4 && ap === 2));
    await clock.advance(70);
    await session.waitForIdle();
    assert.strictEqual(device.subscriptions.length, 1);
    const polled = batches.flatMap(({ samples }) => samples);
    assert.ok(polled.some(({ name }) => name === "value16"));
    assert.ok(polled.some(({ name, runtimeTree }) => name === "dynamic" && runtimeTree?.value === 77));
    assert.ok(!polled.some(({ name }) => name === "value0"));
    assert.ok(batches.every(({ t }, index) => !index || t > batches[index - 1].t));
    assert.ok(device.readBatches.every((items) => items.length <= 16 && items.every(({ size }) => size <= 4)));
    await session.stop({ discardPending: true });
    const count = device.readBatches.length;
    await clock.advance(100);
    assert.strictEqual(device.readBatches.length, count);
}

async function testSequenceGapAndConsumerCadence() {
    const sparse = [{ graphDiv: 200, sidebarDiv: 199 }];
    assert.equal(hasMissingTick(sparse, 0n, 199n), false);
    assert.equal(hasMissingTick(sparse, 0n, 200n), true);
    const clock = new FakeClock();
    const device = fakeXrDap();
    const order = [];
    const watch = { name: "aliased", address: 0x20000000, size: 4 };
    const poll = device.probe.subPoll;
    device.probe.subPoll = async (handle, buffer) => {
        const frames = [0, 1, 3, 4].map((tick) => ({
            tick,
            probeUs: tick * 50000,
            hostUnixUs: 1_000_000 + tick * 50000,
            presentBitmap: 1,
            failBitmap: 0,
            values: [tick]
        }));
        packTestFrames(frames, 1).copy(buffer);
        return { ...(await poll(handle)), writtenFrames: frames.length, skipped: 1, missing: 1 };
    };
    const session = new XrDapSamplingSession(
        { clock, native: device.probe, xrdapMemoryAp: 0 },
        {
            onSampleFrames: (frames) => {
                for (const {
                    samples: [sample]
                } of frames)
                    order.push([sample.bytes.readUInt32LE(0), sample.graph, sample.sidebar]);
            },
            onSampleGap: ({ reason }) => order.push(reason)
        }
    );
    session.setSamplingPlan({ graphItems: [watch], sidebarItems: [watch], graphIntervalMs: 100 });
    session.setSamplingEnabled(true);
    await session.start();
    await clock.advance(10);
    await session.waitForIdle();
    assert.deepStrictEqual(order, [
        [0, true, true],
        [1, false, true],
        "probe_missing_ticks",
        [3, false, true],
        [4, true, true]
    ]);
    assert.strictEqual(session.stats().missedDeadlines, 1);
    await session.stop({ discardPending: true });
}

async function testPartitionedWriteResults() {
    const clock = new FakeClock();
    const device = fakeXrDap({ features: 7, maxItems: 16 });
    const session = new XrDapSamplingSession({ clock, native: device.probe, xrdapMemoryAp: 3 });
    await session.start();
    const plan = Array.from({ length: 17 }, (_, index) => ({
        name: "values[" + index + "]",
        address: 0x20000000 + index * 8,
        bytes: Buffer.alloc(8, index + 1)
    }));
    const result = await session.writeAndVerify(plan);
    assert.deepStrictEqual(
        device.writeBatches.map((batch) => batch.length),
        [16, 16, 2]
    );
    assert.ok(device.writeBatches.flat().every(({ ap, size }) => ap === 3 && size === 4));
    assert.deepStrictEqual(
        result.after.map(({ bytes }) => bytes),
        plan.map(({ bytes }) => bytes)
    );
    const write = device.probe.writeStatic;
    let batches = 0;
    device.probe.writeStatic = async (handle, items) => {
        if (++batches === 2) throw Object.assign(new Error("Lost acknowledgment"), { code: "XRDAP_TIMEOUT" });
        return write(handle, items);
    };
    await assert.rejects(session.writeAndVerify(plan), ({ details }) => {
        assert.strictEqual(details.writtenItems, 8);
        assert.strictEqual(details.resultUnknown, true);
        assert.deepStrictEqual(
            details.results.map(({ state }) => state),
            [...Array(8).fill("written"), ...Array(8).fill("unknown"), "notWritten"]
        );
        return true;
    });
    await session.stop();
}

async function testSvdPeripheralWrites() {
    const device = fakeXrDap();
    const session = new XrDapSamplingSession({ native: device.probe, xrdapMemoryAp: 1, clock: new FakeClock() });
    await session.start();
    const address = 0x40000000;
    for (const size of [1, 2, 4]) {
        const expected = [...device.get(address, size)];
        const bytes = Array(size).fill(size);
        const { writes } = await session.peripheralTransaction({ writes: [{ address, size, expected, bytes }] });
        assert.deepStrictEqual(writes, [{ bytesWritten: size, readBack: bytes }]);
    }
    assert.deepStrictEqual(
        device.writeBatches.flat().map(({ size, ap }) => [size, ap]),
        [
            [1, 1],
            [2, 1],
            [4, 1]
        ]
    );
    const request = { writes: [{ address, size: 4, expected: [0, 0, 0, 0], bytes: [1, 2, 3, 4] }] };
    await assert.rejects(session.peripheralTransaction(request), { code: "PERIPHERAL_VALUE_CHANGED" });
    const epoch = session.targetEpoch;
    session.invalidateTarget();
    await assert.rejects(session.peripheralTransaction({ ...request, expectedTargetEpoch: epoch }), {
        code: "DEBUG_STATE_CHANGED"
    });
    assert.strictEqual(device.writeBatches.length, 3);
    await session.stop();
}

async function testEmptyPlanKeepsConnection() {
    const { native, calls } = createSubStartNative(() => {});
    const clock = new FakeClock();
    const session = new XrDapSamplingSession({ native, clock, xrdapMemoryAp: 0 });
    const plan = { sidebarItems: [{ name: "pair", address: 0x20000000, size: 16, isComposite: true }] };
    session.setSamplingPlan(plan);
    session.setSamplingEnabled(true);
    await session.start();

    const epoch = session.targetEpoch;
    session.setSamplingPlan({ sidebarItems: [] });
    await session.waitForIdle();
    assert.ok(calls.includes("subStop"));
    const afterDrain = calls.length;
    await clock.advance(100);
    assert.strictEqual(calls.length, afterDrain);
    assert.strictEqual(session.stopped, false);

    session.setSamplingPlan(plan);
    await session.waitForIdle();
    assert.deepStrictEqual(
        calls.filter((call) => ["open", "subStart", "subStop", "close"].includes(call)),
        ["open", "subStart", "subStop", "subStart"]
    );
    assert.strictEqual(session.targetEpoch, epoch);
    await session.stop({ discardPending: true });
}

function createReadFailureHarness(failBitmapForPoll, { sidebarItems = [], stallAfterRestart = false } = {}) {
    const clock = new FakeClock();
    let starts = 0;
    let tick = 0;
    let tickStep = 1;
    let items = [];
    let sampling = false;
    const { native, connects, calls } = createSubStartNative((_handle, period, _drop, nextItems) => {
        items = nextItems;
        tick = 0;
        tickStep = Math.round(50000 / period);
        starts++;
        sampling = true;
    });
    const { subPoll, subStop } = native;
    native.subPoll = async (_handle, outBuf) => {
        const meta = await subPoll();
        if (!sampling || (starts > 1 && stallAfterRestart)) return { ...meta, samplingOnProbe: sampling };
        const probeUs = clock.now() * 1000;
        const frame = {
            tick,
            probeUs,
            hostUnixUs: probeUs,
            presentBitmap: (1 << items.length) - 1,
            failBitmap: failBitmapForPoll(starts, clock.now()),
            values: [0, 0]
        };
        tick += tickStep;
        packTestFrames([frame], items.length).copy(outBuf);
        return { ...meta, writtenFrames: 1, suggestedWaitMs: 50, samplingOnProbe: true };
    };
    native.subStop = async () => {
        await subStop();
        sampling = false;
    };
    const frames = [];
    const statuses = [];
    const errors = [];
    const session = new XrDapSamplingSession(
        { clock, native, xrdapMemoryAp: 0 },
        {
            onSampleFrames: (batch) => frames.push(...batch),
            onStatus: (message) => statuses.push({ ...message, ...session.stats() }),
            onDisconnect: (error) => errors.push(error)
        }
    );
    session.setSamplingPlan({
        graphItems: [{ name: "uwTick", address: 0x2000274c, size: 4 }],
        sidebarItems,
        graphIntervalMs: 5
    });
    session.setSamplingEnabled(true);
    return { session, clock, native, connects, calls, frames, statuses, errors };
}

async function testReadFailuresRestartSampling() {
    const { session, clock, connects, calls, frames, statuses, errors } = createReadFailureHarness((starts) =>
        starts === 1 ? 1 : 0
    );
    await session.start();
    await clock.advance(1000);
    const failed = session.stats();
    assert.ok(failed.xrdapFrameHz > 0 && failed.bytesPerSecond > 0);
    assert.strictEqual(failed.actualHz, 0);
    assert.strictEqual(failed.consumers.graphHz, 0);
    assert.ok(failed.xrdapFailedReads > 0);
    assert.ok(frames.every((frame) => frame.samples[0].bytes === null));

    await clock.advance(1000);
    const recovered = session.stats();
    assert.ok(recovered.actualHz > 0);
    assert.ok(recovered.xrdapFailedReads >= failed.xrdapFailedReads);
    assert.deepStrictEqual(connects, [4_000_000, 4_000_000]);
    assert.deepStrictEqual(
        calls.filter((call) => call !== "subPoll"),
        [
            "open",
            "connect:4000000",
            "info",
            "readStatic",
            "subStart",
            "subStop",
            "readStatic",
            "connect:4000000",
            "readStatic",
            "subStart"
        ]
    );
    assert.deepStrictEqual(recovered.xrdapReadRecovery, {
        state: "recovered",
        staticRead: [{ name: "uwTick", address: 0x2000274c, status: 0 }]
    });
    assert.strictEqual(frames.at(-1).samples[0].bytes.readUInt32LE(), 0, "zero is a valid read");
    assert.deepStrictEqual(
        statuses.map(({ key, recoveringSampling }) => [key, recoveringSampling]),
        [
            ["live.xrdapReadRecovering", true],
            ["sb.sampling", false]
        ]
    );
    assert.deepStrictEqual(errors, []);
    await session.stop();
}

async function testPartialFailureKeepsOtherConsumerSampling() {
    const { session, clock, connects, calls } = createReadFailureHarness(() => 2, {
        sidebarItems: [{ name: "other", address: 0x20000000, size: 4 }]
    });
    await session.start();
    await clock.advance(3500);
    const stats = session.stats();
    assert.strictEqual(stats.actualHz, 0);
    assert.strictEqual(stats.consumers.graphHz, 0);
    assert.ok(stats.consumers.sidebarHz > 0);
    assert.ok(stats.xrdapFailedReads > 0);
    assert.strictEqual(stats.xrdapReadRecovery, null);
    assert.deepStrictEqual(connects, [4_000_000]);
    assert.strictEqual(calls.filter((call) => call === "subStart").length, 1);
    await session.stop();
}

async function testReadFailureRecoveryIsBounded() {
    for (const stallAfterRestart of [false, true]) {
        const { session, clock, calls, errors } = createReadFailureHarness(() => 1, { stallAfterRestart });
        await session.start();
        await clock.advance(4000);
        assert.strictEqual(session.samplingEnabled, false);
        assert.strictEqual(session.stats().recoveringSampling, false);
        assert.strictEqual(calls.filter((call) => call === "subStart").length, 2);
        assert.strictEqual(errors.length, 1);
        assert.strictEqual(errors[0].code, "XRDAP_SAMPLE_READ_FAILED");
        assert.strictEqual(errors[0].details.xrdapReadRecovery.state, "failed");
        assert.ok(errors[0].details.xrdapFailedReads > 0);
        await session.stop();
        assert.strictEqual(calls.at(-1), "close");
    }
}

async function testStopCancelsReadRecovery() {
    const { session, clock, native, calls, connects, errors } = createReadFailureHarness(() => 1);
    const { readStatic } = native;
    let finishRead;
    const readPending = new Promise((resolve) => {
        finishRead = resolve;
    });
    native.readStatic = async (...args) => {
        const results = await readStatic(...args);
        if (args[1][0].name === "uwTick") await readPending;
        return results;
    };
    await session.start();
    await clock.advance(1600);
    assert.strictEqual(calls.at(-1), "readStatic");
    assert.strictEqual(session.stats().recoveringSampling, true);
    const stopped = session.stop();
    finishRead();
    await stopped;
    assert.deepStrictEqual(connects, [4_000_000]);
    assert.strictEqual(session.stats().recoveringSampling, false);
    assert.strictEqual(calls.at(-1), "close");
    assert.deepStrictEqual(errors, []);
}

async function testSubStartFallsBackToSafeClock() {
    const clock = new FakeClock();
    let attempts = 0;
    const { native, connects } = createSubStartNative(async () => {
        attempts++;
        if (attempts === 1) throw subStartStatusError(0x83, 0x04);
    });
    const statuses = [];
    const session = new XrDapSamplingSession(
        { spec: "usb:XRobot-XRDAP-AABB", clockHz: 20_000_000, xrdapMemoryAp: 0, native, clock },
        { onStatus: (message) => statuses.push(message) }
    );
    session.setSamplingPlan({
        graphItems: [{ name: "a", address: 0x20000000, size: 4 }],
        graphIntervalMs: 1
    });
    session.setSamplingEnabled(true);
    await session.start();
    assert.deepStrictEqual(connects, [20_000_000, 4_000_000]);
    assert.strictEqual(attempts, 2);
    assert.strictEqual(session.stats().adapterSpeedKhz, 4000);
    assert.deepStrictEqual(session.clockFallback, { from: 20000, to: 4000 });
    assert.deepStrictEqual(statuses, [
        {
            key: "live.xrdapClockFallback",
            params: { from: 20000, to: 4000 },
            severity: "warning"
        }
    ]);
    await session.stop();
}

async function testSubStartKeepsClockForOtherFailures() {
    const clock = new FakeClock();
    const { native, connects, calls } = createSubStartNative(async () => {
        throw subStartStatusError(0x83, 0x02);
    });
    const statuses = [];
    const session = new XrDapSamplingSession(
        { spec: "usb:XRobot-XRDAP-AABB", clockHz: 20_000_000, xrdapMemoryAp: 0, native, clock },
        { onStatus: (message) => statuses.push(message) }
    );
    session.setSamplingPlan({
        graphItems: [{ name: "a", address: 0x20000000, size: 4 }],
        graphIntervalMs: 1
    });
    session.setSamplingEnabled(true);
    await assert.rejects(
        () => session.start(),
        (error) => error.code === "XRDAP_STATUS" && error.status === 0x02
    );
    assert.deepStrictEqual(connects, [20_000_000]);
    assert.strictEqual(statuses.length, 0);
    assert.strictEqual(calls.filter((call) => call === "subStart").length, 1);
    assert.strictEqual(calls.includes("close"), true);
}

async function testWorkerBatchingAndArchiveAppendFrames() {
    const outbound = [];
    let sessionHandlers;
    const port = new EventEmitter();
    port.postMessage = (msg) => outbound.push(msg);

    runWorker(port, { backend: "xrdap" }, (_cfg, handlers) => {
        sessionHandlers = handlers;
        return {
            targetEpoch: 0,
            samplingEnabled: true,
            stopped: false,
            unlimitedActive: true,
            stats: () => ({ backend: "xrdap" }),
            setSamplingPlan() {},
            setSamplingEnabled() {},
            stop: async () => true
        };
    });

    const frames = Array.from({ length: 50 }, (_, i) => ({
        t: 1000 + i * 0.2,
        samples: [{ name: "v", bytes: Buffer.from(new Int32Array([i * 10]).buffer) }]
    }));
    sessionHandlers.onSampleFrames(frames, { graphNames: ["v"], sidebarNames: [] });
    const sampleMsg = outbound.find((m) => m.event === "samples");
    assert.ok(sampleMsg);
    assert.strictEqual(sampleMsg.batch.length, 1);
    assert.strictEqual(sampleMsg.batch[0].frames.length, 50);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xrdap-archive-"));
    try {
        const archive = new SamplingArchive({ rootDir: dir });
        await archive.ready;
        const ok = archive.appendFrames(
            frames.map((f, i) => ({
                timestampMs: f.t,
                samples: [{ name: "v [int32_t]", value: i * 10, valueText: String(i * 10) }]
            })),
            "scope0"
        );
        assert.strictEqual(ok, true);
        assert.strictEqual(archive.queue.length, 1, "50 frames encoded into 1 queued batch");
        await archive.flush();
        const raw = fs.readFileSync(archive.dataPath);
        const decoded = decodeRecords(raw);
        assert.strictEqual(decoded.rows.length, 50);
        assert.strictEqual(decoded.rows[49].t, 1000 + 49 * 0.2);
        await archive.dispose();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function testWorkerSubscriptionGenerationAndDrain() {
    const clock = new FakeClock();
    const outbound = [];
    const port = new EventEmitter();
    port.postMessage = (message) => outbound.push(message);
    const starts = [];
    let value = 100;
    let itemCount;
    const { native } = createSubStartNative((_handle, _period, _drop, items) => {
        starts.push(items[0].name);
        itemCount = items.length;
    });
    const poll = native.subPoll;
    native.subPoll = async (_handle, buffer) => {
        packTestFrames(
            [
                {
                    tick: value,
                    probeUs: value,
                    hostUnixUs: 1_700_000_000_000_000n + BigInt(value),
                    presentBitmap: 2 ** itemCount - 1,
                    failBitmap: 0,
                    values: Array.from({ length: itemCount }, (_, index) => value + index)
                }
            ],
            itemCount
        ).copy(buffer);
        value++;
        return { ...(await poll()), writtenFrames: 1 };
    };
    runWorker(
        port,
        { backend: "xrdap" },
        (_cfg, handlers) => new XrDapSamplingSession({ native, clock, xrdapMemoryAp: 0 }, handlers)
    );
    const request = async (id, method, args = [], generation = 0) => {
        port.emit("message", { id, method, args, generation });
        await waitFor(() => outbound.some((msg) => msg.id === id));
        return outbound.find((msg) => msg.id === id);
    };
    const plan = (item) => ({ graphItems: [{ address: 0x20000000, ...item }], unlimited: true });
    await request(1, "setSamplingPlan", [plan({ name: "old", size: 256, isComposite: true })], 1);
    await request(2, "setSamplingEnabled", [true], 2);
    await request(3, "start");
    await request(4, "setDeliveryHold", [true]);
    await request(5, "setSamplingPlan", [plan({ name: "new", size: 4 })], 3);
    await waitFor(() => starts.length === 2);
    const ack = () => port.emit("message", { ack: true });
    const stopped = request(6, "stop", [{}], 4);
    await waitFor(() => outbound.some((msg) => msg.event === "samples" && msg.state.stopped));
    assert.deepStrictEqual(starts, ["old", "new"]);
    assert.ok(!outbound.some((msg) => msg.id === 6), "stop must wait for delivery");
    const delivered = outbound.filter((msg) => msg.event === "samples").flatMap((msg) => msg.batch);
    assert.deepStrictEqual(
        delivered.map((b) => [b.generation, b.frames[0].samples.map(({ name, bytes }) => [name, bytes.length])]),
        [
            [2, [["old", 256]]],
            [3, [["new", 4]]]
        ]
    );
    const oldBytes = delivered[0].frames[0].samples[0].bytes;
    assert.deepStrictEqual(
        Array.from({ length: 32 }, (_, index) => oldBytes.readBigUInt64LE(index * 8)),
        Array.from({ length: 32 }, (_, index) => BigInt(100 + index))
    );
    assert.strictEqual(delivered[1].frames[0].samples[0].bytes.readUInt32LE(0), 101);
    ack();
    assert.strictEqual((await stopped).result, true);
}

async function testReadOnlyPeripheralWidths() {
    const { native } = createSubStartNative(() => {});
    let requests = [];
    native.readStatic = async (_handle, items) => {
        requests.push(items);
        return items.map(() => ({ value: 0x12345678, status: 0 }));
    };
    const session = new XrDapSamplingSession({ native, xrdapMemoryAp: 1, clock: new FakeClock() });
    await session.start();
    requests = [];
    const address = 0x40000000;
    const reads = [
        { address, size: 1 },
        { address: address + 2, size: 2 },
        { address: address + 4, size: 4 }
    ];
    assert.deepStrictEqual((await session.peripheralTransaction({ reads })).reads, [
        [0x78],
        [0x78, 0x56],
        [0x78, 0x56, 0x34, 0x12]
    ]);
    assert.deepStrictEqual(
        requests[0].map(({ size }) => size),
        [1, 2, 4]
    );
    assert.ok(requests[0].every(({ ap }) => ap === 1));
    await assert.rejects(session.peripheralTransaction({ writes: [{ ...reads[0], bytes: [1], expected: [0] }] }), {
        code: "PERIPHERAL_ACCESS_UNSUPPORTED"
    });
    assert.strictEqual(requests.length, 1);
    await session.stop();
}

function testRateTitleXrDapFormatting() {
    const speedControl = require("../src/webview/liveWatch/samplingSpeedControl");
    const xrTitle = speedControl.rateTitle(
        {
            backend: "xrdap",
            effectiveIntervalMs: 0,
            targetIntervalMs: 0.2,
            p95DurationMs: 0,
            limitedBy: "probe",
            hostHoldMs: 0,
            adapterSpeedKhz: 8000,
            xrdapDroppedFrames: 0,
            xrdapSkippedTicks: 2,
            xrdapBacklogBytes: 128,
            xrdapRingBytes: 4096
        },
        30,
        ""
    );
    assert.ok(xrTitle.includes("Backend: XR-DAP"), xrTitle);
    assert.ok(xrTitle.includes("Period: 200us"), xrTitle);
    assert.ok(xrTitle.includes("XR-DAP dropped: 0 | skipped: 2 | fail: 0"), xrTitle);
    assert.ok(xrTitle.includes("Ring: 128/4096B"), xrTitle);

    const openocdTitle = speedControl.rateTitle(
        {
            effectiveIntervalMs: 10,
            frequencyHz: 100,
            p95DurationMs: 2,
            missedDeadlines: 0
        },
        30,
        ""
    );
    assert.ok(!openocdTitle.includes("XR-DAP"), openocdTitle);

    const freqInput = { max: "200" };
    const ctrl = speedControl.create({
        document: { getElementById: (id) => (id === "frequency" ? freqInput : null) },
        post: () => {},
        t: (k) => k
    });
    ctrl.receiveStatus({
        backend: "xrdap",
        limits: { minFrequencyHz: 0.1, maxFrequencyHz: 100000 },
        running: true,
        xrdapDroppedFrames: 0,
        xrdapSkippedTicks: 0,
        xrdapFailedValues: 0
    });
    assert.strictEqual(freqInput.max, "100000");
    assert.strictEqual(ctrl.formatRateText(5000, 20000, true), "XR-DAP | 20.0kb/s | 5000.0Hz");
    assert.strictEqual(ctrl.formatRateText(10000, 40000, true), "XR-DAP | 40.0kb/s | 10000.0Hz");
    assert.strictEqual(ctrl.formatRateText(10001, 40004, true), "XR-DAP | 40.0kb/s | 10.0kHz");
    assert.strictEqual(ctrl.formatRateText(25600, 102400, true), "XR-DAP | 102.4kb/s | 25.6kHz");
    ctrl.receiveStatus({
        backend: "xrdap",
        running: true,
        xrdapDroppedFrames: 1,
        xrdapSkippedTicks: 5,
        xrdapFailedValues: 12,
        telemetryMetrics: [{ id: "link", label: "Link", value: "USB", inline: true }]
    });
    assert.strictEqual(
        ctrl.formatRateText(4900, 19600, true),
        "XR-DAP | 19.6kb/s | 4900.0Hz",
        "rate bar hides drop/skip/fail counters and inline telemetry metrics"
    );
}

async function testSessionStatsReportsXrDapItemLimitAndOverflow() {
    const clock = new FakeClock();
    const native = {
        available: true,
        async open() {
            return { handle: 1 };
        },
        async connectSwd() {
            return 0x2ba01477;
        },
        async info() {
            return { version: 2, features: 0x7f, maxItems: 32, maxDepth: 8, ringBytes: 4096, packetSize: 1024 };
        },
        async subConfigure() {},
        async subStart() {},
        async subStop() {},
        async poll() {
            return { bytes: 0, dropped: 0, skipped: 0, fail: 0, backlogBytes: 0, ringBytes: 4096 };
        },
        async readStatic(_handle, items) {
            return items.map((it) => ({
                id: it.id,
                status: 0,
                value: 0,
                bytes: Buffer.alloc(it.size)
            }));
        },
        async readMem(_handle, _ap, size) {
            return Buffer.alloc(size);
        },
        async close() {}
    };
    const session = new XrDapSamplingSession({ spec: "usb:1", xrdapMemoryAp: 0, clock, native });
    await session.start();
    const mk = (count) =>
        Array.from({ length: count }, (_, index) => ({
            name: `v${index}`,
            address: 0x2000_0000 + index * 4,
            size: 4
        }));
    session.setSamplingPlan({ graphItems: mk(32), sidebarItems: [], ramSectionRanges: [], graphIntervalMs: 10 });
    assert.strictEqual(session.stats().xrdapMaxItems, 32);
    assert.strictEqual(session.stats().xrdapOverflowCount, 0);
    session.setSamplingPlan({ graphItems: mk(35), sidebarItems: [], ramSectionRanges: [], graphIntervalMs: 10 });
    assert.strictEqual(session.stats().xrdapMaxItems, 32);
    assert.strictEqual(session.stats().xrdapOverflowCount, 3);
    await session.stop();
}

async function testSessionReadOnce64AndWriteAndVerify() {
    const clock = new FakeClock();
    const memory = new Map([[0x2000_0000, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])]]);
    let failingAddress = null;
    const native = {
        available: true,
        async open() {
            return { handle: 1 };
        },
        async connectSwd() {
            return 0x2ba01477;
        },
        async info() {
            return { version: 2, features: 0x7f, maxItems: 32, maxDepth: 8, ringBytes: 4096, packetSize: 1024 };
        },
        async readStatic(_h, items) {
            return items.map((it) => {
                const buf = memory.get(it.addr) || Buffer.alloc(it.size);
                return {
                    id: it.id,
                    status: 0,
                    value: buf.readUInt32LE(0),
                    bytes: Buffer.from(buf.subarray(0, it.size))
                };
            });
        },
        async writeStatic(_h, items) {
            return items.map(({ id, addr, bytes }) => {
                if (addr === failingAddress) return { id, status: 0x1f };
                memory.set(addr, Buffer.from(bytes));
                return { id, status: 0 };
            });
        },
        async close() {}
    };

    const session = new XrDapSamplingSession({ spec: "usb:test", xrdapMemoryAp: 0, native, clock });
    await session.start();
    assert.strictEqual(session.stats().canWrite, true);

    const read64 = await session.readOnce([{ name: "v64", address: 0x2000_0000, size: 8 }]);
    assert.strictEqual(read64.length, 1);
    assert.strictEqual(read64[0].bytes.readBigUInt64LE(0), 0x0807_0605_0403_0201n);

    const newBytes = Buffer.alloc(8);
    newBytes.writeBigUInt64LE(0x1122_3344_5566_7788n, 0);
    const tx = await session.writeAndVerify([{ name: "v64", address: 0x2000_0000, bytes: newBytes }]);
    assert.strictEqual(tx.halted, false);
    assert.strictEqual(tx.before[0].bytes.readBigUInt64LE(0), 0x0807_0605_0403_0201n);
    assert.strictEqual(tx.after[0].bytes.readBigUInt64LE(0), 0x1122_3344_5566_7788n);

    await assert.rejects(
        () => session.writeAndVerify([{ name: "bad", address: 0x2000_0000, bytes: Buffer.from([1, 2, 3]) }]),
        (err) => err && err.code === "XRDAP_UNSUPPORTED_WRITE_ITEM"
    );

    session.invalidateTarget();
    await assert.rejects(
        () => session.writeAndVerify([{ name: "v64", address: 0x2000_0000, bytes: newBytes }], 5000, [], 0),
        (err) => err && err.code === "WRITE_TARGET_CHANGED"
    );

    failingAddress = 0x2000_0000;
    await assert.rejects(
        () =>
            session.writeAndVerify([
                { name: "v64", address: failingAddress, bytes: newBytes },
                { name: "other", address: 0x2000_0010, bytes: Buffer.from([42, 0, 0, 0]) }
            ]),
        {
            code: "XRDAP_WRITE_FAILED",
            retryable: false,
            details: {
                status: 0x1f,
                written: true,
                writtenItems: 1,
                totalItems: 2,
                resultUnknown: true,
                results: [
                    { name: "v64", state: "unknown" },
                    { name: "other", state: "written" }
                ],
                verified: false
            }
        }
    );
    assert.strictEqual(memory.get(0x2000_0010).readUInt32LE(0), 42);

    await session.stop();
}

async function testWriteRejectsStaleTargetAndMissingCapability() {
    const { native, calls } = createSubStartNative(() => {});
    native.writeStatic = async () => {
        calls.push("writeStatic");
        return [{ status: 0 }];
    };
    const clock = new FakeClock();
    const session = new XrDapSamplingSession({ native, clock, xrdapMemoryAp: 0 });
    await session.start();
    const item = { name: "gain", address: 0x2000_0000, bytes: Buffer.from([1, 0, 0, 0]) };
    const readStatic = native.readStatic;
    native.readStatic = async (...args) => {
        const result = await readStatic(...args);
        session.invalidateTarget();
        return result;
    };
    await assert.rejects(session.writeAndVerify([item]), {
        code: "WRITE_TARGET_CHANGED",
        details: {
            written: false,
            writtenItems: 0,
            totalItems: 1,
            resultUnknown: false,
            verified: false,
            results: [{ name: "gain", state: "notWritten" }]
        }
    });
    await session.stop();

    const info = native.info;
    const readOnly = new XrDapSamplingSession({
        xrdapMemoryAp: 0,
        native: {
            ...native,
            readStatic,
            async info() {
                const capabilities = await info();
                return { ...capabilities, features: capabilities.features & ~(1 << 1) };
            }
        },
        clock
    });
    await readOnly.start();
    assert.strictEqual(readOnly.stats().canWrite, false);
    await assert.rejects(readOnly.writeAndVerify([item]), { code: "XRDAP_WRITE_UNAVAILABLE" });
    assert.ok(!calls.includes("writeStatic"));
    await readOnly.stop();
}

(async () => {
    await scenario("A clock fallback invalidates queued writes before reconnecting the selected AP", async () => {
        const clock = new FakeClock();
        let starts = 0;
        const { native, connects } = createSubStartNative((_h, _period, _drop, items) => {
            assert.ok(items.every(({ ap }) => ap === 1));
            if (++starts === 2) throw subStartStatusError(0x83, 0x04);
        });
        const readStatic = native.readStatic;
        native.readStatic = (handle, items) => {
            assert.ok(items.every(({ ap }) => ap === 1));
            return readStatic(handle, items);
        };
        const writes = [];
        native.writeStatic = async (_handle, items) => {
            writes.push(...items);
            return items.map(() => ({ status: 0 }));
        };
        const session = new XrDapSamplingSession({
            native,
            clock,
            xrdapMemoryAp: 1,
            clockHz: 8_000_000,
            target: "stm32wbax.cfg"
        });
        const plan = { graphItems: [{ name: "gain", address: 0x20000004, size: 4 }], graphIntervalMs: 1 };
        session.setSamplingPlan(plan);
        session.setSamplingEnabled(true);
        await session.start();
        const epoch = session.targetEpoch;
        const connect = native.connectSwd;
        native.connectSwd = (...args) => {
            assert.ok(session.targetEpoch > epoch);
            assert.strictEqual(session.canWrite, false);
            return connect(...args);
        };
        const item = { name: "gain", address: 0x20000004, bytes: [0, 0, 0, 0] };
        session.setIntervalMs(2);
        await assert.rejects(session.writeAndVerify([item], 5000, [], epoch), { code: "WRITE_TARGET_CHANGED" });
        assert.deepStrictEqual(writes, []);
        assert.deepStrictEqual(connects, [8_000_000, 4_000_000]);
        assert.strictEqual(session.canWrite, true);
        await session.writeAndVerify([item], 5000, [{ address: 0x20000000, bytes: [0, 0, 0, 0] }], session.targetEpoch);
        assert.strictEqual(writes[0].ap, 1);
        await session.stop();
        const unknown = new XrDapSamplingSession({ native, clock });
        await assert.rejects(unknown.start(), { code: "XRDAP_UNSUPPORTED_TARGET" });
        assert.strictEqual(connects.length, 2);
    });
    await scenario("Probe-side stop drains the last frames and disconnects once", async () => {
        const clock = new FakeClock();
        const { native, calls } = createSubStartNative(() => {});
        const poll = native.subPoll;
        let polls = 0;
        native.subPoll = async (_handle, buffer) => {
            const meta = await poll();
            const pendingFrames = ++polls === 1 ? 1 : 0;
            packTestFrames(
                [{ tick: polls, probeUs: polls, hostUnixUs: polls, presentBitmap: 1, failBitmap: 0, values: [polls] }],
                1
            ).copy(buffer);
            return { ...meta, pendingFrames, writtenFrames: 1 };
        };
        native.writeStatic = async () => {
            throw new Error("Unexpected write");
        };
        const events = [];
        const session = new XrDapSamplingSession(
            { clock, native, xrdapMemoryAp: 0 },
            {
                onSampleFrames: (frames) => events.push(frames[0].samples[0].bytes[0]),
                onDisconnect: (error) => events.push(error.code)
            }
        );
        session.setSamplingPlan({ graphItems: [{ name: "tick", address: 0x20000000, size: 4 }], graphIntervalMs: 1 });
        session.setSamplingEnabled(true);
        await session.start();
        await clock.advance(50);
        assert.deepStrictEqual(events, [1, 2, "XRDAP_SAMPLING_STOPPED"]);
        assert.strictEqual(session.connectionFailed, true);
        assert.strictEqual(session.canWrite, false);
        assert.strictEqual(session.setSamplingEnabled(true), false);
        await session.stop();
        assert.ok(!calls.includes("subStop"));
    });
    await scenario(
        "One-shot reads reassemble aligned batches on the target AP and isolate unavailable items",
        async () => {
            const base = 0x20000000;
            const clock = new FakeClock();
            const { native } = createSubStartNative(() => {});
            const info = native.info;
            native.info = async () => ({ ...(await info()), maxItems: 2 });
            const requests = [];
            let failAt;
            native.readStatic = async (_handle, items) => {
                assert.ok(items.length <= 2 && items.every(({ ap }) => ap === 1));
                requests.push(items);
                return items.map(({ addr, size }) => ({
                    status: addr === failAt ? 1 : 0,
                    value: 0,
                    bytes: Buffer.from(Array.from({ length: size }, (_, i) => (addr + i) & 255))
                }));
            };
            const session = new XrDapSamplingSession({ clock, native, xrdapMemoryAp: 1, target: "stm32wbax.cfg" });
            await session.start();
            requests.length = 0;
            const items = [
                { name: "descriptor", address: base + 1, size: 12, isComposite: true },
                { name: "value", address: base + 20, size: 4 }
            ];
            const values = await session.readOnce(items);
            assert.deepStrictEqual(
                values.map(({ name, bytes }) => [name, [...bytes]]),
                [
                    ["descriptor", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]],
                    ["value", [20, 21, 22, 23]]
                ]
            );
            assert.ok(requests.length > 1 && requests.flat().every(({ addr, size }) => addr % Math.min(size, 4) === 0));
            failAt = base + 2;
            const partial = await session.readOnce(items);
            assert.strictEqual(partial[0].bytes, null);
            assert.deepStrictEqual(partial[1].bytes, values[1].bytes);
            const scalar = { kind: "scalar", byteSize: 4, watchType: "u32", typeName: "uint32_t" };
            const runtime = {
                ...items[1],
                runtimeLayout: { root: 0, types: [scalar] },
                runtimeRanges: [{ start: base, end: base + 64 }]
            };
            assert.strictEqual((await session.readOnce([runtime]))[0].runtimeTree.value, 0x17161514);
            const unavailable = await session.readOnce([{ ...runtime, runtimeRanges: [] }, items[1]]);
            assert.strictEqual(unavailable[0].diagnostic.code, "LIVE_ADDRESS_NOT_RAM");
            assert.deepStrictEqual(unavailable[1].bytes, values[1].bytes);
            requests.length = 0;
            await assert.rejects(session.readOnce([{ name: "bad", address: 0xfffffffe, size: 4 }]), {
                code: "XRDAP_UNSUPPORTED_ITEM"
            });
            await assert.rejects(session.readOnce([{ name: "big", address: 0, size: 0x80000000 }]), {
                code: "LIVE_READ_BUDGET_EXCEEDED"
            });
            assert.deepStrictEqual(requests, []);
            const read = native.readStatic;
            native.readStatic = async (...args) => {
                const result = await read(...args);
                session.invalidateTarget();
                return result;
            };
            await assert.rejects(session.readOnce(items), { code: "DEBUG_STATE_CHANGED" });
            assert.strictEqual(requests.length, 1);
            await session.stop();
        }
    );
    await scenario("XR-DAP emits a composite only from one frame's bytes", testCompositeFrameSampling);
    await scenario(
        "Reported probe limits keep static, overflow and runtime objects on one connection",
        testCapabilityLimitedSampling
    );
    await scenario(
        "A missing tick breaks the wave and a shared value is delivered at both cadences",
        testSequenceGapAndConsumerCadence
    );
    await scenario("XR-DAP batches variable writes and reports each uncertain result", testPartitionedWriteResults);
    await scenario(
        "XR-DAP SVD writes retain width, compare the expected bytes and reject stale generations",
        testSvdPeripheralWrites
    );
    await scenario(
        "An empty XR-DAP plan pauses the subscription and reuses the connection",
        testEmptyPlanKeepsConnection
    );
    await scenario("XrDapSamplingSession lifecycle, monotonic clamp, drain on stop", testSessionLifecycleAndDrain);
    await scenario("XRDAP SUB_START 0x04 retries at 4 MHz", testSubStartFallsBackToSafeClock);
    await scenario("XRDAP SUB_START keeps the clock for other statuses", testSubStartKeepsClockForOtherFailures);
    await scenario(
        "XRDAP reports successful sample rates and restarts after all reads fail",
        testReadFailuresRestartSampling
    );
    await scenario(
        "XRDAP keeps sampling when another consumer still receives data",
        testPartialFailureKeepsOtherConsumerSampling
    );
    await scenario("XRDAP stops after one recovery attempt without data", testReadFailureRecoveryIsBounded);
    await scenario("XRDAP does not reconnect if stopped during the recovery read", testStopCancelsReadRecovery);
    await scenario(
        "XR-DAP subscription generation and acknowledged stop drain",
        testWorkerSubscriptionGenerationAndDrain
    );
    await scenario("XR-DAP peripheral reads keep widths and reject writes", testReadOnlyPeripheralWidths);
    await scenario(
        "XrDapSamplingSession 8-byte readOnce and online writeAndVerify",
        testSessionReadOnce64AndWriteAndVerify
    );
    await scenario(
        "XR-DAP writes require the current target and write capability",
        testWriteRejectsStaleTargetAndMissingCapability
    );
    await scenario(
        "samplingWorker multi-frame IPC and SamplingArchive.appendFrames",
        testWorkerBatchingAndArchiveAppendFrames
    );
    await scenario(
        "XR-DAP rateTitle includes backend, period, drop/skip/fail, ring stats",
        testRateTitleXrDapFormatting
    );
    await scenario(
        "XR-DAP stats exposes max items and host-polled overflow count beyond 32 items",
        testSessionStatsReportsXrDapItemLimitAndOverflow
    );
    await scenario(
        "XR-DAP anchors probe timestamps when clockValid is false and handles probe timer reset",
        async () => {
            const clock = new FakeClock(1_700_000_000_000);
            const { native } = createSubStartNative(() => {});
            const poll = native.subPoll;
            let call = 0;
            native.subPoll = async (_handle, buffer) => {
                call++;
                const frames =
                    call === 1
                        ? [
                              {
                                  tick: 0,
                                  probeUs: 1000n,
                                  hostUnixUs: 1000n,
                                  presentBitmap: 1,
                                  failBitmap: 0,
                                  values: [1]
                              },
                              {
                                  tick: 1,
                                  probeUs: 2000n,
                                  hostUnixUs: 2000n,
                                  presentBitmap: 1,
                                  failBitmap: 0,
                                  values: [2]
                              }
                          ]
                        : [
                              // Probe counter reset to 500 us while host advanced 10 ms.
                              {
                                  tick: 2,
                                  probeUs: 500n,
                                  hostUnixUs: 500n,
                                  presentBitmap: 1,
                                  failBitmap: 0,
                                  values: [3]
                              }
                          ];
                packTestFrames(frames, 1).copy(buffer);
                return {
                    ...(await poll()),
                    writtenFrames: frames.length,
                    suggestedWaitMs: 10,
                    samplingOnProbe: true,
                    clockValid: false
                };
            };
            const delivered = [];
            const session = new XrDapSamplingSession(
                { native, clock, xrdapMemoryAp: 0 },
                { onSampleFrames: (frames) => delivered.push(...frames) }
            );
            session.setSamplingPlan({
                graphItems: [{ name: "a", address: 0x20000000, size: 4 }],
                graphIntervalMs: 1
            });
            session.setSamplingEnabled(true);
            await session.start();
            await clock.advance(1);
            assert.strictEqual(delivered.length, 2);
            assert.strictEqual(delivered[1].t - delivered[0].t, 1);
            assert.ok(Math.abs(delivered[1].t - clock.now()) < 1, "anchored to host clock instead of raw probeUs");
            await clock.advance(10);
            assert.strictEqual(delivered.length, 3);
            assert.ok(delivered[2].t > delivered[1].t && Math.abs(delivered[2].t - clock.now()) < 1);
            await session.stop({ discardPending: true });
        }
    );
    await scenario(
        "XR-DAP aligns host-polled overflow frames with lagging probe timestamps without clamping probe frames",
        async () => {
            const clock = new FakeClock(1_700_000_010_000);
            const device = fakeXrDap({ features: 7, maxItems: 1 });
            const base = 0x20000000;
            device.word(base, 1);
            device.word(base + 4, 2);
            const poll = device.probe.subPoll;
            let tick = 0;
            const LAG_US = 5_000_000n;
            device.probe.subPoll = async (handle, buffer) => {
                const nowUs = BigInt(Math.round(clock.now() * 1000));
                const frames = [
                    {
                        tick: tick++,
                        probeUs: BigInt(tick * 10_000),
                        hostUnixUs: nowUs - LAG_US - 10_000n,
                        presentBitmap: 1,
                        failBitmap: 0,
                        values: [tick]
                    },
                    {
                        tick: tick++,
                        probeUs: BigInt(tick * 10_000),
                        hostUnixUs: nowUs - LAG_US,
                        presentBitmap: 1,
                        failBitmap: 0,
                        values: [tick]
                    }
                ];
                packTestFrames(frames, 1).copy(buffer);
                return {
                    ...(await poll(handle)),
                    writtenFrames: frames.length,
                    suggestedWaitMs: 20,
                    samplingOnProbe: true,
                    clockValid: true
                };
            };
            const delivered = [];
            const session = new XrDapSamplingSession(
                { clock, native: device.probe, xrdapMemoryAp: 0 },
                { onSampleFrames: (frames) => delivered.push(...frames) }
            );
            session.setSamplingPlan({
                graphItems: [
                    { name: "probeVar", address: base, size: 4 },
                    { name: "hostVar", address: base + 4, size: 4 }
                ],
                graphIntervalMs: 10
            });
            session.setSamplingEnabled(true);
            await session.start();
            await clock.advance(120);
            const probeFrames = delivered.filter((frame) => frame.samples.some((s) => s.name === "probeVar"));
            const hostFrames = delivered.filter((frame) => frame.samples.some((s) => s.name === "hostVar"));
            assert.ok(probeFrames.length >= 6);
            assert.ok(hostFrames.length >= 1);
            const probeSpanMs = probeFrames.at(-1).t - probeFrames[0].t;
            assert.ok(probeSpanMs >= 60, `probe timestamps must advance normally, got span ${probeSpanMs} ms`);
            assert.ok(
                Math.abs(hostFrames.at(-1).t - probeFrames.at(-1).t) < 200,
                "host-polled items align with probe timeline"
            );
            await session.stop({ discardPending: true });
        }
    );
    console.log("XRDAP session tests passed");
})().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
