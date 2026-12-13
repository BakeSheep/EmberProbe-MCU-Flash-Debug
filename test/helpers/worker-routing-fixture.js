"use strict";

const { parentPort, workerData } = require("worker_threads");
const { run } = require("../../src/samplingWorker");
const { registerWorkerSessionFactory } = require("../../src/backends/workerRegistry");
const { ManagedOpenOcdSession } = require("../../src/liveWatch");
const { FakeOpenOcdServer } = require("./fake-openocd-server");

// Replaces only the external OpenOCD child process while keeping the real workerRegistry + samplingWorker dispatch.
registerWorkerSessionFactory("openocd", (options, handlers) => {
    const session = new ManagedOpenOcdSession(options, handlers);
    const server = new FakeOpenOcdServer();
    session.start = async () => {
        await server.start();
        server.seed(0x20000000, [11, 22, 33, 44]);
        session.tcl.attach(await server.connect());
        return { gdbPort: options.gdbPort || 3333, tclPort: options.port || 6666 };
    };
    const origStats = session.stats.bind(session);
    session.stats = () => ({
        ...origStats(),
        factoryUsed: "openocd",
        businessBackendId: options.backendId || "",
        workerFactoryId: options.workerFactoryId || ""
    });
    const origStop = session.stop.bind(session);
    session.stop = async (...args) => {
        const closed = await origStop(...args);
        await server.stop();
        return closed;
    };
    return session;
});

registerWorkerSessionFactory("mock-wireless", (options, handlers) => {
    let stopped = false;
    const session = {
        targetEpoch: 1,
        samplingEnabled: false,
        get stopped() {
            return stopped;
        },
        capabilities: options.workerCapabilitiesUpdate || {
            read: true,
            runtimeRead: true,
            write: true,
            peripherals: true,
            rtt: false
        },
        async start() {
            handlers.onStatus?.({ key: "mock.started" });
            return { started: true };
        },
        async stop() {
            stopped = true;
            return true;
        },
        setWatch() {},
        setSamplingPlan() {},
        setIntervalMs() {},
        setSamplingEnabled(enabled) {
            this.samplingEnabled = Boolean(enabled);
        },
        async writeAndVerify(items) {
            return { written: items.length };
        },
        stats() {
            return {
                factoryUsed: "mock-wireless",
                businessBackendId: options.backendId || "",
                workerFactoryId: options.workerFactoryId || ""
            };
        }
    };
    return session;
});

run(parentPort, workerData);
