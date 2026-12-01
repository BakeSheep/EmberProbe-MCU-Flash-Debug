"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { XrDapSamplingSession } = require("../src/xrdapSession");
const { run: runWorker } = require("../src/samplingWorker");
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
                    hostUnixUs: 1_700_000_000_000n,
                    presentBitmap: 3,
                    failBitmap: 0,
                    values: [10, 20]
                },
                {
                    tick: 1,
                    probeUs: 1200,
                    hostUnixUs: 1_700_000_000_200n,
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
                    hostUnixUs: 1_700_000_000_100n,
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
        running: true,
        xrdapDroppedFrames: 0,
        xrdapSkippedTicks: 0,
        xrdapFailedValues: 0
    });
    assert.strictEqual(freqInput.max, "100000");
    assert.strictEqual(ctrl.formatRateText(5000, 20000, true), "XR-DAP | 20.0kb/s | 5000.0Hz");
    ctrl.receiveStatus({
        backend: "xrdap",
        running: true,
        xrdapDroppedFrames: 1,
        xrdapSkippedTicks: 5,
        xrdapFailedValues: 12
    });
    assert.strictEqual(ctrl.formatRateText(4900, 19600, true), "XR-DAP | 19.6kb/s | 4900.0Hz | drop:1 skip:5 fail:12");
}

async function testSessionReadOnce64AndWriteAndVerify() {
    const clock = new FakeClock();
    const memory = new Map([[0x2000_0000, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])]]);
    let nextFailStatus = 0;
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
            if (nextFailStatus !== 0) {
                return items.map((it) => ({ id: it.id, status: nextFailStatus }));
            }
            for (const it of items) {
                memory.set(it.addr, Buffer.from(it.bytes));
            }
            return items.map((it) => ({ id: it.id, status: 0 }));
        },
        async close() {}
    };

    const session = new XrDapSamplingSession({ spec: "usb:test", native, clock });
    await session.start();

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

    nextFailStatus = 0x1f;
    await assert.rejects(
        () => session.writeAndVerify([{ name: "v64", address: 0x2000_0000, bytes: newBytes }]),
        (err) => err && err.code === "XRDAP_WRITE_FAILED"
    );

    await session.stop();
}

(async () => {
    await scenario("XrDapSamplingSession lifecycle, monotonic clamp, drain on stop", testSessionLifecycleAndDrain);
    await scenario(
        "XrDapSamplingSession 8-byte readOnce and online writeAndVerify",
        testSessionReadOnce64AndWriteAndVerify
    );
    await scenario(
        "samplingWorker multi-frame IPC and SamplingArchive.appendFrames",
        testWorkerBatchingAndArchiveAppendFrames
    );
    await scenario(
        "XR-DAP rateTitle includes backend, period, drop/skip/fail, ring stats",
        testRateTitleXrDapFormatting
    );
    console.log("XRDAP session tests passed");
})().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
