"use strict";

const { EventEmitter } = require("events");
const assert = require("assert");
const { FakeClock } = require("./helpers/fake-clock");
const { scenario } = require("./helpers/scenario");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { readNearDapSettings, validateNearDapSettings } = require("../src/backends/nearDap");
const {
    createFlashKeepAlive,
    createDirectKeepAlive,
    createSamplingKeepAlive
} = require("../src/backends/nearDap/flashKeepAlive");
const { withNearDapFlashEndpoint } = require("../src/nearDapFlash");

function fixture() {
    const clock = new FakeClock();
    const coordinator = new ProbeCoordinator();
    const host = { _probeCoordinator: coordinator, _backendRouter: { generation: 1 } };
    const config = { port: "COM17", wireless: true, flashKeepAliveMs: 30000 };
    const options = { serialPort: "COM17", mode: "sle", highBaudrate: 2000000 };
    const prepare = createFlashKeepAlive(host, () => config, clock);
    const port = { closed: 0, closeIdle: () => port.closed++ };
    return { coordinator, host, config, prepare, options, clock, port };
}

async function main() {
    await scenario("The flash keep-alive duration is bounded and zero disables it", () => {
        const read = (value) =>
            readNearDapSettings({ get: (key, fallback) => (key === "nearDap.flashKeepAliveMs" ? value : fallback) })
                .flashKeepAliveMs;
        assert.strictEqual(read(undefined), 30000);
        for (const value of [0, 120000]) {
            validateNearDapSettings({ "nearDap.flashKeepAliveMs": value });
            assert.strictEqual(read(value), value);
        }
        for (const value of [-1, 1.5, "30000", 120001]) {
            assert.throws(() => validateNearDapSettings({ "nearDap.flashKeepAliveMs": value }), {
                code: "INVALID_CONFIG_VALUE"
            });
            assert.strictEqual(read(value), 0);
        }
    });

    await scenario(
        "SLE keeps one quiet handle across downloads and expires relative to the latest handoff",
        async () => {
            const { coordinator, prepare, options, clock, port } = fixture();
            assert.strictEqual(prepare(options), null);
            const first = coordinator.acquire("download");
            assert.strictEqual(prepare(options).park(port), true);
            first.release();
            await clock.advance(29999);
            const second = coordinator.acquire("download");
            const ticket = prepare(options);
            assert.strictEqual(ticket.take(), port);
            assert.strictEqual(ticket.take(), undefined);
            await clock.advance(30000);
            assert.strictEqual(port.closed, 0);
            assert.strictEqual(ticket.park(port), true);
            second.release();
            await clock.advance(30000);
            assert.strictEqual(port.closed, 1);
            assert.strictEqual(clock.tasks.size, 0);
        }
    );

    await scenario(
        "A different operation, generation, shutdown or changed selection immediately releases the UART",
        () => {
            for (const event of [
                "acquire",
                "transition",
                "close",
                "reset",
                "config",
                "generation",
                "peer",
                "auto",
                "off",
                "wired"
            ]) {
                const { coordinator, host, prepare, config, options, port, clock } = fixture();
                const lease = coordinator.acquire("download");
                const current = prepare(options);
                assert.ok(current.park(port));
                if (event === "transition") lease.transition("debugStart").release();
                else if (event === "acquire") {
                    lease.release();
                    coordinator.acquire("liveStart").release();
                } else if (event === "close") coordinator.close();
                else if (event === "reset") coordinator.reset();
                else if (event === "config") coordinator.releaseIdle();
                else {
                    if (event === "generation") host._backendRouter.generation++;
                    if (event === "peer") options.peer = "001122334455";
                    if (event === "auto") config.port = "auto";
                    if (event === "off") config.flashKeepAliveMs = 0;
                    if (event === "wired") config.wireless = false;
                    assert.strictEqual(prepare(options)?.take(), undefined);
                }
                assert.strictEqual(port.closed, 1, event);
                assert.strictEqual(clock.tasks.size, 0);
                coordinator.close();
                assert.strictEqual(current.park(port), false);
            }
        }
    );

    await scenario("An unplugged UART retries setup only, while peer or flash failures never replay", async () => {
        for (const failure of ["NEARDAP_IO", "NEARDAP_PEER_INVALID", "flash", "bridge"]) {
            const { coordinator, prepare, options, port } = fixture();
            coordinator.acquire("download");
            prepare(options).park(port);
            let opens = 0;
            let parks = 0;
            let flashes = 0;
            options.transportFactory = () => ({
                async open(serial) {
                    opens++;
                    if (serial && failure.startsWith("NEARDAP_"))
                        throw Object.assign(Error(failure), { code: failure });
                    return {};
                },
                async close(opts) {
                    if (opts?.park) parks++;
                }
            });
            options.bridgeFactory = () => ({
                start: async () => 1234,
                async stop() {
                    if (failure === "bridge") throw Error(failure);
                }
            });
            const task = async () => {
                flashes++;
                if (failure === "flash") throw Error(failure);
                return { ok: true };
            };
            const result = withNearDapFlashEndpoint(options, task, prepare(options));
            if (["NEARDAP_PEER_INVALID", "flash"].includes(failure)) await assert.rejects(result, new RegExp(failure));
            else await result;
            assert.strictEqual(opens, failure === "NEARDAP_IO" ? 2 : 1);
            assert.strictEqual(flashes, failure === "NEARDAP_PEER_INVALID" ? 0 : 1);
            assert.strictEqual(parks, failure === "NEARDAP_IO" ? 1 : 0);
        }
    });

    await scenario(
        "Direct keep-alive retains quiet handle for chipInfo and agentRead in SLE and wired modes only",
        async () => {
            for (const mode of ["sle", "wired"]) {
                const clock = new FakeClock();
                const coordinator = new ProbeCoordinator();
                const host = { _probeCoordinator: coordinator, _backendRouter: { generation: 1 } };
                const config = {
                    port: mode === "sle" ? "COM17" : "/dev/ttyUSB1",
                    mode,
                    wireless: mode === "sle",
                    wifi: false,
                    flashKeepAliveMs: 30000
                };
                const options = {
                    serialPort: config.port,
                    mode,
                    highBaudrate: 2000000
                };
                const prepare = createDirectKeepAlive(host, () => config, clock);
                const port = { closed: 0, closeIdle: () => port.closed++ };

                // Rejected when no eligible lease is held or when holding download/liveStart.
                assert.strictEqual(prepare(options), null);
                const dl = coordinator.acquire("download");
                assert.strictEqual(prepare(options), null);
                dl.release();

                const first = coordinator.acquire("chipInfo");
                assert.strictEqual(prepare(options).park(port), true);
                first.release();
                await clock.advance(29999);
                assert.strictEqual(port.closed, 0);

                // Same lease reuses the parked handle; switching to agentRead releases it for ownership isolation.
                const second = coordinator.acquire("chipInfo");
                const ticket = prepare(options);
                assert.strictEqual(ticket.take(), port);
                assert.strictEqual(ticket.park(port), true);
                second.release();

                const agentFirst = coordinator.acquire("agentRead");
                assert.strictEqual(port.closed, 1);
                port.closed = 0;
                assert.strictEqual(prepare(options).park(port), true);
                agentFirst.release();
                const agentSecond = coordinator.acquire("agentRead");
                const agentTicket = prepare(options);
                assert.strictEqual(agentTicket.take(), port);
                assert.strictEqual(agentTicket.park(port), true);
                agentSecond.release();

                // Disabled for wifi, auto port, and flashKeepAliveMs = 0.
                for (const change of [
                    () => (config.wifi = true),
                    () => (config.port = "auto"),
                    () => (config.flashKeepAliveMs = 0)
                ]) {
                    const prev = { ...config };
                    change();
                    assert.strictEqual(prepare(options), null);
                    Object.assign(config, prev);
                    assert.strictEqual(port.closed, 1);
                    const holder = coordinator.acquire("chipInfo");
                    port.closed = 0;
                    assert.strictEqual(prepare(options).park(port), true);
                    holder.release();
                }

                // Mode change, generation change, and coordinator close immediately release.
                config.mode = mode === "sle" ? "wired" : "sle";
                config.wireless = config.mode === "sle";
                assert.strictEqual(prepare(options)?.take(), undefined);
                assert.strictEqual(port.closed, 1);
                config.mode = mode;
                config.wireless = mode === "sle";

                const gLease = coordinator.acquire("chipInfo");
                port.closed = 0;
                assert.strictEqual(prepare(options).park(port), true);
                host._backendRouter.generation++;
                assert.strictEqual(prepare(options)?.take(), undefined);
                assert.strictEqual(port.closed, 1);
                gLease.release();

                const cLease = coordinator.acquire("chipInfo");
                port.closed = 0;
                assert.strictEqual(prepare(options).park(port), true);
                coordinator.close();
                assert.strictEqual(port.closed, 1);
                assert.strictEqual(clock.tasks.size, 0);
                cLease.release();
            }
        }
    );

    await scenario(
        "Sampling keep-alive retains idle Worker across liveWatch and liveStart and terminates on release",
        async () => {
            function makeFakeWorker() {
                const worker = new EventEmitter();
                worker.messages = [];
                worker.terminated = 0;
                worker.releasedBeforeTerminate = false;
                worker.postMessage = (msg) => {
                    worker.messages.push(msg);
                    if (msg?.releaseIdle) {
                        queueMicrotask(() => worker.emit("message", { event: "idleReleased" }));
                    }
                };
                worker.terminate = async () => {
                    worker.releasedBeforeTerminate = worker.messages.some((m) => m?.releaseIdle);
                    worker.terminated++;
                    worker.emit("exit", 0);
                };
                return worker;
            }
            for (const mode of ["sle", "wired"]) {
                const clock = new FakeClock();
                const coordinator = new ProbeCoordinator();
                const host = { _probeCoordinator: coordinator, _backendRouter: { generation: 1 } };
                const config = {
                    port: mode === "sle" ? "COM17" : "/dev/ttyUSB1",
                    mode,
                    wireless: mode === "sle",
                    wifi: false,
                    flashKeepAliveMs: 30000
                };
                const options = { serialPort: config.port, mode, highBaudrate: 2000000 };
                const prepare = createSamplingKeepAlive(host, () => config, clock);

                // Ineligible leases return null.
                assert.strictEqual(prepare(options), null);
                const chip = coordinator.acquire("chipInfo");
                assert.strictEqual(prepare(options), null);
                chip.release();

                // Ticket created under liveStart must still park after transitioning to liveWatch.
                const w1 = makeFakeWorker();
                const startLease = coordinator.acquire("liveStart");
                const startTicket = prepare(options);
                const live = startLease.transition("liveWatch");
                assert.strictEqual(startTicket.parkWorker(w1), true);
                live.release();
                await clock.advance(29999);
                assert.strictEqual(w1.terminated, 0);

                const restart = coordinator.acquire("liveStart");
                const reused = prepare(options).takeWorker();
                assert.strictEqual(reused, w1);
                assert.strictEqual(prepare(options).parkWorker(reused), true);
                restart.release();

                // Different operation (chipInfo) releases idle handle, awaits idleReleased, and terminates Worker.
                const nextChip = coordinator.acquire("chipInfo");
                await coordinator.waitForIdleRelease();
                assert.deepStrictEqual(w1.messages, [{ releaseIdle: true }]);
                assert.strictEqual(w1.releasedBeforeTerminate, true);
                assert.strictEqual(w1.terminated, 1);
                nextChip.release();

                // Timeout releases idle Worker.
                const w2 = makeFakeWorker();
                const live2 = coordinator.acquire("liveStart").transition("liveWatch");
                assert.strictEqual(prepare(options).parkWorker(w2), true);
                live2.release();
                await clock.advance(30000);
                await new Promise((r) => setImmediate(r));
                assert.deepStrictEqual(w2.messages, [{ releaseIdle: true }]);
                assert.strictEqual(w2.terminated, 1);
                assert.strictEqual(clock.tasks.size, 0);

                // Mode change, wifi, auto, and zero timeout reject and release immediately.
                const w3 = makeFakeWorker();
                const live3 = coordinator.acquire("liveStart").transition("liveWatch");
                assert.strictEqual(prepare(options).parkWorker(w3), true);
                live3.release();
                config.wifi = true;
                assert.strictEqual(prepare(options), null);
                await new Promise((r) => setImmediate(r));
                assert.strictEqual(w3.terminated, 1);
                config.wifi = false;

                // Unexpected Worker exit while parked clears timer cleanly.
                const w4 = makeFakeWorker();
                const live4 = coordinator.acquire("liveStart").transition("liveWatch");
                assert.strictEqual(prepare(options).parkWorker(w4), true);
                live4.release();
                w4.emit("exit", 1);
                assert.strictEqual(clock.tasks.size, 0);
                coordinator.close();
            }
        }
    );
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
