"use strict";
const { parentPort, workerData } = require("worker_threads");
const { run } = require("../../src/samplingWorker");
const { ManagedOpenOcdSession } = require("../../src/liveWatch");
const { FakeOpenOcdServer } = require("./fake-openocd-server");
run(parentPort, { intervalMs: 20, ...workerData }, (options, handlers) => {
    if (options.backendId === "test-drain") {
        const plans = [];
        return {
            capabilities: { drainOnStop: true },
            start() {},
            setSamplingPlan(_plan, delivery) {
                plans.push(delivery);
            },
            setSamplingEnabled() {},
            stop({ discardPending } = {}) {
                if (!discardPending)
                    plans.forEach((delivery, i) =>
                        handlers.onSampleFrames([{ t: i + 1, samples: [] }], null, delivery)
                    );
                return true;
            }
        };
    }
    const session = new ManagedOpenOcdSession(options, handlers);
    const server = new FakeOpenOcdServer();
    session.start = async () => {
        await server.start();
        server.seed(0x20000000, [1, 2, 3, 4]);
        session.tcl.attach(await server.connect());
        session.setSamplingEnabled(true);
    };
    const stop = session.stop.bind(session);
    session.stop = async () => {
        const closed = await stop();
        await server.stop();
        return closed;
    };
    return session;
});
