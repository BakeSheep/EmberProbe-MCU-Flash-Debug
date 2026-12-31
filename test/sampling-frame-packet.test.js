"use strict";
const assert = require("assert");
const { MessageChannel } = require("worker_threads");
const { EventEmitter } = require("events");
const { run } = require("../src/samplingWorker");
const { loadModule } = require("./helpers/load-module");
const { packFrames, unpackFrames } = require("../src/sampling/framePacket");
const { scenario } = require("./helpers/scenario");

function denseFrames() {
    return Array.from({ length: 32 }, (_, i) => ({
        t: 100.1 + i / 3,
        samples: [0, 1, 2, 3].map((j) => ({
            name: "scalar" + j,
            bytes: Uint8Array.from([i, j, i + j, 255]),
            failed: false,
            graph: j % 2 === 0,
            sidebar: i % 3 === 0
        }))
    }));
}

async function main() {
    await scenario("dense scalar frames survive transferred buffers without changing values or flags", async () => {
        const frames = denseFrames();
        const packet = packFrames(frames);
        assert.ok(packet);
        const { port1, port2 } = new MessageChannel();
        try {
            const received = new Promise((resolve) => port2.once("message", resolve));
            port1.postMessage(packet, [packet.data.buffer, packet.times.buffer]);
            assert.equal(packet.data.byteLength, 0);
            assert.equal(packet.times.byteLength, 0);
            assert.deepStrictEqual(unpackFrames(await received), frames);
        } finally {
            port1.close();
            port2.close();
        }
    });
    scenario("worker flush packs dense frames and SamplingSession delivers them with generation and ACK", () => {
        const delivered = [];
        const wire = [];
        let handlers;
        class Worker extends EventEmitter {
            constructor() {
                super();
                this.port = new EventEmitter();
                this.port.postMessage = (message, transfer) => {
                    const cloned = structuredClone(message, { transfer: transfer || [] });
                    wire.push(cloned);
                    this.emit("message", cloned);
                };
                run(this.port, {}, (_options, next) => {
                    handlers = next;
                    return { samplingEnabled: true, stopped: false, stats: () => ({}) };
                });
            }
            postMessage(message) {
                this.port.emit("message", message);
            }
        }
        const { SamplingSession } = loadModule("src/samplingSession.js", { worker_threads: { Worker } });
        const session = new SamplingSession(
            {},
            {
                onSampleFrames: (frames, consumers) => delivered.push({ frames, consumers }),
                onSampleGap: (gap) => delivered.push({ gap })
            }
        );
        const frames = denseFrames();
        const consumers = { graphNames: ["scalar0"], sidebarNames: ["scalar1"] };
        handlers.onSampleFrames(frames, consumers);
        assert.ok(wire[0].batch[0].packet);
        assert.deepStrictEqual(delivered, [{ frames, consumers }]);
        handlers.onSampleGap({ startT: 111, endT: 112 });
        handlers.onSampleFrames(frames, consumers);
        assert.deepStrictEqual(delivered.slice(1), [{ gap: { startT: 111, endT: 112 } }, { frames, consumers }]);
        session.generation++;
        handlers.onSampleFrames(frames, consumers, { generation: 0 });
        assert.equal(delivered.length, 3, "stale packed frames stay filtered");
    });
    scenario("unsupported schemas stay on the original clone path", () => {
        assert.equal(packFrames(denseFrames().slice(0, 2)), null);
        const invalid = denseFrames();
        invalid[0].samples[0] = null;
        assert.equal(packFrames(invalid), null);
        invalid[0] = null;
        assert.equal(packFrames(invalid), null);
        for (const change of [
            (frame) => frame.samples.pop(),
            (frame) => (frame.samples[0].name = "renamed"),
            (frame) => (frame.samples[0].failed = true),
            (frame) => (frame.samples[0].bytes = null),
            (frame) => (frame.samples[0].bytes = [0, 1, 2, 3]),
            (frame) => (frame.samples[0].bytes = new Uint8Array(8)),
            (frame) => (frame.samples[0].address = 0x20000000),
            (frame) => (frame.samples[0].diagnostic = "read error"),
            (frame) => (frame.samples[0].t = frame.t + 1),
            (frame) => (frame.runtimeEpoch = 1),
            (frame) => (frame.t = NaN)
        ]) {
            const frames = denseFrames();
            change(frames[12]);
            assert.equal(packFrames(frames), null);
        }
        const sparse = denseFrames();
        delete sparse[0].samples[0];
        assert.equal(packFrames(sparse), null);
        sparse[12] = null;
        assert.equal(packFrames(sparse), null);
    });
}
main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
