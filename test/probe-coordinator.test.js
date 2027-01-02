"use strict";
const assert = require("assert");
const { throwsCode } = require("./helpers/assertions");
const { ProbeCoordinator, PROBE_OPERATIONS } = require("../src/probeCoordinator");

const coordinator = new ProbeCoordinator();
assert.deepStrictEqual(
    coordinator.snapshot(),
    Object.fromEntries(PROBE_OPERATIONS.map((name) => [name, false])),
    "all probe operations should start inactive"
);

const yielding = coordinator.acquire("rtt");
coordinator.assertAvailable("download", ["rtt"]);
assert.throws(() => coordinator.assertAvailable("download"), { code: "PROBE_BUSY", activeOperation: "rtt" });
yielding.release();

const download = coordinator.acquire("download");
assert.throws(() => coordinator.assertAvailable("liveStart", ["rtt"]), {
    code: "PROBE_BUSY",
    activeOperation: "download"
});
assert.strictEqual(download.operation, "download");
assert.strictEqual(coordinator.isActive("download"), true);
assert.strictEqual(coordinator.anyActive(), true);
assert.strictEqual(coordinator.firstActive(["chipInfo", "download"]), "download");

assert.throws(
    () => coordinator.acquire("chipInfo"),
    (error) =>
        error.code === "PROBE_BUSY" &&
        error.requestedOperation === "chipInfo" &&
        error.activeOperation === "download" &&
        error.details?.activeOperation === "download" &&
        error.details?.requestedOperation === "chipInfo"
);

download.release();
assert.strictEqual(coordinator.isActive("download"), false);
download.release();
assert.strictEqual(coordinator.anyActive(), false, "release should be idempotent");

const starting = coordinator.acquire("liveStart");
const running = starting.transition("liveWatch");
assert.strictEqual(starting.released, true);
assert.strictEqual(running.operation, "liveWatch");
assert.strictEqual(coordinator.isActive("liveStart"), false);
assert.strictEqual(coordinator.isActive("liveWatch"), true);
throwsCode(() => starting.transition("chipInfo"), "STALE_PROBE_LEASE");
running.release();

const debugStart = coordinator.acquire("debugStart");
const debugServer = debugStart.transition("debugServer");
assert.strictEqual(coordinator.isActive("debugStart"), false);
assert.strictEqual(coordinator.isActive("debugServer"), true);
throwsCode(() => coordinator.acquire("download"), "PROBE_BUSY");
debugServer.release();

assert.throws(
    () => coordinator.isActive("unknown"),
    (error) => error.code === "INVALID_PROBE_OPERATION" && error.operation === "unknown"
);

const chip = coordinator.acquire("chipInfo");
coordinator.reset();
assert.strictEqual(chip.released, true);
assert.strictEqual(coordinator.anyActive(), false);

// Shutdown closes the coordinator: held leases still release, but nothing new can start.
const held = coordinator.acquire("liveWatch");
coordinator.close();
assert.throws(
    () => coordinator.acquire("agentRead"),
    (error) =>
        error.code === "PROBE_BUSY" &&
        error.activeOperation === "shutdown" &&
        error.requestedOperation === "agentRead" &&
        error.retryable === false
);
held.release();
assert.strictEqual(coordinator.anyActive(), false);
assert.throws(
    () => coordinator.acquire("download"),
    (error) => error.activeOperation === "shutdown"
);

// liveWatch and liveStart share idle compatibility; other operations immediately release and waitForIdleRelease awaits async cleanup.
(async () => {
    const idleCoordinator = new ProbeCoordinator();
    let released = 0;
    let resolveAsync;
    const finishAsync = new Promise((resolve) => (resolveAsync = resolve));

    const l1 = idleCoordinator.acquire("liveStart").transition("liveWatch");
    assert.ok(idleCoordinator.retainIdle("liveWatch", () => (released++, finishAsync)));
    l1.release();

    const l2 = idleCoordinator.acquire("liveStart");
    assert.strictEqual(released, 0, "liveStart preserves liveWatch idle handle");
    l2.release();

    const l3 = idleCoordinator.acquire("download");
    assert.strictEqual(released, 1, "download immediately releases liveWatch idle handle");
    let waited = false;
    const waiting = idleCoordinator.waitForIdleRelease().then(() => (waited = true));
    await Promise.resolve();
    assert.strictEqual(waited, false, "waitForIdleRelease waits until async cleanup settles");
    resolveAsync();
    await waiting;
    assert.strictEqual(waited, true);
    l3.release();

    console.log("Probe coordinator tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
