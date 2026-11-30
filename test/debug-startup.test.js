"use strict";
const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { deploymentFixture } = require("./helpers/deployment-fixture");
const { loadDeploymentPlan, publicPlan } = require("../src/services/deploymentPlan");
const { snapshotDeployment } = require("../src/services/deploymentTransaction");
const { DebugStartup } = require("../src/services/debugStartup");

function target(plan, snapshot, mode = "bootloader") {
    const commands = [],
        events = [],
        memory = new Map();
    const write = (address, bytes) => [...bytes].forEach((byte, index) => memory.set(address + index, byte));
    for (const section of plan.runtime.sections) write(section.address, section.data);
    const cpuid = Buffer.alloc(4);
    cpuid.writeUInt32LE(0x410fc271);
    write(0xe000ed00, cpuid);
    const session = {
        config: { __emberprobeDeployment: { plan: publicPlan(plan), snapshot, mode } },
        executionEpoch: 0,
        running: false,
        stopWaiters: new Set(),
        sendEvent: (event) => events.push(event),
        mi: {
            command: async (command) => {
                commands.push(command);
                if (command.startsWith("-data-list-register-names"))
                    return { "register-names": ["msp", "sp", "pc", "xpsr", "control", "primask"] };
                if (command.startsWith("-data-read-memory-bytes")) {
                    const [, address, size] = command.split(" ");
                    const bytes = Buffer.from(
                        Array.from({ length: Number(size) }, (_, index) => memory.get(Number(address) + index) || 0)
                    );
                    return { memory: [{ begin: address, contents: bytes.toString("hex") }] };
                }
                if (command.startsWith("-data-write-memory-bytes")) {
                    const [, address, data] = command.split(" ");
                    write(Number(address), Buffer.from(data, "hex"));
                }
                if (command.startsWith("-break-insert")) return { bkpt: { number: "7", type: "hw breakpoint" } };
                return {};
            }
        },
        execute: async () => {
            session.running = true;
            session.executionEpoch++;
            queueMicrotask(() => {
                if (session.neverStops) return;
                session.running = false;
                for (const waiter of session.stopWaiters)
                    waiter.resolve({ data: { reason: "breakpoint-hit", bkptno: "7" } });
            });
        },
        interrupt: async () => {
            session.running = false;
        }
    };
    const clock = new FakeClock();
    return { session, commands, events, memory, clock, startup: new DebugStartup(session, clock) };
}

(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "debug-startup-"));
    let snapshot;
    try {
        await deploymentFixture(root);
        const plan = await loadDeploymentPlan(root, "qspi-copy");
        snapshot = await snapshotDeployment(plan);
        await scenario("Verify real bootloader handoff before exposing a matching runtime", async () => {
            const runtime = target(plan, snapshot);
            await runtime.startup.start();
            assert(runtime.commands.some((command) => command.startsWith("-break-insert -h -t *0x24000008")));
            assert.strictEqual(runtime.startup.evidence.status, "match");
            runtime.memory.set(0x24000009, 0xff);
            await assert.rejects(runtime.startup.verify(), { code: "DEPLOYMENT_RUNTIME_MISMATCH" });
            assert.strictEqual(runtime.startup.evidence.status, "mismatch");
            runtime.startup.invalidate();
            assert.strictEqual(runtime.startup.evidence.status, "unknown");
        });
        await scenario(
            "Direct RAM startup writes LMA payloads, seeds the vector and never resets after loading",
            async () => {
                const runtime = target(plan, snapshot, "ram");
                await runtime.startup.start();
                const firstWrite = runtime.commands.findIndex((command) =>
                    command.startsWith("-data-write-memory-bytes")
                );
                assert(firstWrite > 0);
                assert(!runtime.commands.slice(firstWrite).some((command) => command.includes("monitor reset")));
                assert(runtime.commands.some((command) => command.startsWith("-data-write-memory-bytes 0x24000020")));
                assert(runtime.commands.some((command) => command.includes("set $msp")));
                assert(runtime.commands.some((command) => command.startsWith("-data-write-memory-bytes 0xe000ed08")));
                await runtime.startup.start(true);
                assert.strictEqual(runtime.startup.evidence.status, "match");
            }
        );
        await scenario("Attach performs only halt and target comparison", async () => {
            const runtime = target(plan, snapshot);
            runtime.session.config.attach = true;
            await runtime.startup.start();
            assert(!runtime.commands.some((command) => /reset|write-memory|flash write|break-insert/.test(command)));
            assert.strictEqual(runtime.startup.evidence.status, "match");
        });
        await scenario("Restart suspends only enabled software traps until runtime verification succeeds", async () => {
            const runtime = target(plan, snapshot);
            const command = runtime.session.mi.command;
            runtime.session.mi.command = async (text) =>
                text === "-break-list"
                    ? {
                          BreakpointTable: {
                              body: [
                                  { number: "2", type: "breakpoint", enabled: "y" },
                                  { number: "3", type: "breakpoint", enabled: "n" },
                                  { number: "4", type: "hw breakpoint", enabled: "y" }
                              ]
                          }
                      }
                    : command(text);
            await runtime.startup.start(true);
            assert(runtime.commands.includes("-break-disable 2"));
            assert(runtime.commands.includes("-break-enable 2"));
            assert(!runtime.commands.some((text) => /break-(?:disable|enable) [34]/.test(text)));
            runtime.memory.set(0x24000009, 255);
            runtime.commands.length = 0;
            await assert.rejects(runtime.startup.start(true), { code: "DEPLOYMENT_RUNTIME_MISMATCH" });
            assert(!runtime.commands.some((text) => text.startsWith("-break-enable")));
            assert.strictEqual(runtime.session.running, false);
        });
        await scenario("Boot timeout keeps the core halted and removes its temporary hardware breakpoint", async () => {
            const runtime = target(plan, snapshot);
            await runtime.startup.initialize();
            runtime.session.neverStops = true;
            const operation = runtime.startup.handoff();
            const failed = assert.rejects(operation, { code: "DEPLOYMENT_BOOT_TIMEOUT" });
            await runtime.clock.advance(30000);
            await failed;
            assert.strictEqual(runtime.session.running, false);
            assert(runtime.commands.includes("-break-delete 7"));
            assert.strictEqual(runtime.session.stopWaiters.size, 0);
        });
        await scenario("Reject unsupported server, register layout and software handoff breakpoint", async () => {
            const grouped = target(plan, snapshot);
            grouped.session.config.serverGroup = "group";
            await assert.rejects(grouped.startup.initialize(), /single-core/);
            const software = target(plan, snapshot);
            await software.startup.initialize();
            software.session.mi.command = async () => ({ bkpt: { number: "8", type: "breakpoint" } });
            await assert.rejects(software.startup.handoff(), /hardware breakpoint/);
        });
    } finally {
        await snapshot?.dispose();
        await fs.rm(root, { recursive: true, force: true });
    }
    console.log("Structured bootloader/RAM startup and runtime byte verification passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
