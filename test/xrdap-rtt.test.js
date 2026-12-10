"use strict";

const assert = require("node:assert/strict");
const { XrDapSamplingSession } = require("../src/xrdapSession");
const { FakeClock } = require("./helpers/fake-clock");
const { fakeXrDap } = require("./helpers/fake-xrdap");
const { scenario } = require("./helpers/scenario");

async function testTransport() {
    const clock = new FakeClock();
    const device = fakeXrDap({ features: 7, maxItems: 16 });
    const base = 0x20000000;
    const up = base + 24;
    const down = up + 24;
    const upRing = base + 0x100;
    const downRing = base + 0x200;
    const name = base + 0x300;
    const block = { source: "address", address: base, size: 64, exact: true };
    device.put(base, Buffer.from("SEGGER RTT"));
    device.word(base + 16, 1);
    device.word(base + 20, 1);
    device.put(name, Buffer.from("Terminal\0"));
    [name, upRing, 8, 2, 6, 1].forEach((word, index) => device.word(up + index * 4, word));
    [name, downRing, 8, 6, 4, 0].forEach((word, index) => device.word(down + index * 4, word));
    device.put(upRing + 6, Buffer.from("ab"));
    device.put(upRing, Buffer.from("cd"));
    const session = new XrDapSamplingSession({ native: device.probe, clock, xrdapMemoryAp: 2 });
    session.setSamplingPlan({ graphItems: [{ name: "watch", address: base + 0x400, size: 4 }], graphIntervalMs: 5 });
    session.setSamplingEnabled(true);
    await session.start();
    const transact = (operation, args = {}) => session.rttControl({ operation, block, ...args });
    const { channels } = await transact("start");
    assert.deepStrictEqual(channels.up, [{ index: 0, name: "Terminal", size: 8, flags: 1, mode: "trim" }]);
    const { output } = await transact("poll", { channels: [0] });
    assert.equal(output[0].data.toString(), "abcd");
    assert.equal(device.get(up + 16, 4).readUInt32LE(0), 2);
    assert.equal((await transact("poll", { channels: [0] })).output.length, 0);
    assert.deepStrictEqual(await transact("input", { channel: 0, data: Buffer.from("wxyz") }), { bytesWritten: 4 });
    assert.equal(device.get(downRing + 6, 2).toString(), "wx");
    assert.equal(device.get(downRing, 2).toString(), "yz");
    assert.equal(device.get(down + 12, 4).readUInt32LE(0), 2);
    assert.equal((await transact("setMode", { channel: 0, mode: "skip" })).changed, true);
    assert.equal((await transact("snapshot", { channels: [0] })).snapshot.channels[0].mode, "skip");
    assert.equal(device.subscriptions.length, 1);
    assert.equal(session.samplingEnabled, true);
    assert.ok(device.readBatches.flat().every(({ ap }) => ap === 2));

    const count = device.writeBatches.length;
    const epoch = session.targetEpoch;
    session.invalidateTarget();
    await assert.rejects(transact("poll", { channels: [0], expectedTargetEpoch: epoch }), {
        code: "DEBUG_STATE_CHANGED"
    });
    device.word(up + 4, 0x40000000);
    await assert.rejects(transact("poll", { channels: [0] }), { code: "RTT_INVALID_LAYOUT" });
    assert.ok(!device.readBatches.flat().some(({ addr }) => addr === 0x40000000));
    device.word(up + 4, upRing);
    device.word(up + 12, 4);
    const read = device.probe.readStatic;
    device.probe.readStatic = async (handle, items) => {
        const results = await read(handle, items);
        if (items.some(({ addr }) => addr === upRing + 2)) device.word(up + 4, upRing + 16);
        return results;
    };
    await assert.rejects(transact("poll", { channels: [0] }), { code: "RTT_IDENTITY_CHANGED" });
    assert.equal(device.writeBatches.length, count, "invalidated descriptors cannot advance a consumer cursor");

    // Verify retryable header-missing error on start, unsupported operation, and invalid channel bounds.
    await assert.rejects(transact("unknownOp"), { code: "RTT_ACCESS_UNSUPPORTED" });
    await assert.rejects(transact("poll", { channels: [0, 1] }), { code: "RTT_INVALID_CHANNEL" });
    await assert.rejects(transact("input", { channel: 0, data: Buffer.alloc(1025) }), { code: "RTT_WRITE_TOO_LARGE" });
    await assert.rejects(transact("input", { channel: 0, data: Buffer.alloc(16) }), { code: "RTT_INPUT_BUSY" });
    device.put(base, Buffer.from("NOT_RTT___"));
    await assert.rejects(transact("start"), (err) => err.code === "RTT_INVALID_LAYOUT" && err.retryable === true);
    await session.stop({ discardPending: true });
}

scenario("Native RTT uses the sampling connection and verifies ring offsets before writing", testTransport)
    .then(() => console.log("XR-DAP RTT tests passed"))
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
