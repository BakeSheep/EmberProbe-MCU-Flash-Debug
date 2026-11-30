"use strict";

// Real ARM GDB against a memory-only target: monitor commands are acknowledged, never sent to hardware.
const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { MiClient, quote } = require("../../src/debug/mi");
const { deploymentFixture } = require("../helpers/deployment-fixture");
const { loadDeploymentPlan, publicPlan } = require("../../src/services/deploymentPlan");
const { snapshotDeployment } = require("../../src/services/deploymentTransaction");
const { DebugStartup } = require("../../src/services/debugStartup");
const { RspMemory } = require("./rsp-memory");

(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "deployment-native-"));
    const memory = new RspMemory(),
        mi = new MiClient();
    let snapshot;
    try {
        await deploymentFixture(root);
        const plan = await loadDeploymentPlan(root, "qspi-copy");
        snapshot = await snapshotDeployment(plan);
        // Include M-profile system registers so direct-RAM startup must discover and program them through GDB.
        memory.registers = Buffer.alloc(20 * 4);
        memory.xml = memory.xml.replace(
            "</feature></target>",
            '<reg name="msp" bitsize="32" regnum="17"/><reg name="psp" bitsize="32" regnum="18"/><reg name="control" bitsize="32" regnum="19"/></feature></target>'
        );
        const cpuid = Buffer.alloc(4);
        cpuid.writeUInt32LE(0x410fc271);
        [...cpuid].forEach((byte, index) => memory.memory.set(0xe000ed00 + index, byte));
        const remote = await memory.start();
        mi.start(process.env.IMAGE_GDB || "arm-none-eabi-gdb", root);
        await mi.command("-gdb-set auto-load off");
        await mi.command(`-file-exec-and-symbols ${quote(snapshot.runtime)}`);
        await mi.command(`-target-select extended-remote ${remote}`);
        const events = [];
        const session = {
            mi,
            config: { __emberprobeDeployment: { mode: "ram", plan: publicPlan(plan), snapshot } },
            executionEpoch: 0,
            running: false,
            sendEvent: (event) => events.push(event),
            interrupt: async () => {}
        };
        const startup = new DebugStartup(session);
        await startup.start();
        assert.strictEqual(startup.evidence.status, "match");
        assert.strictEqual(memory.read(0xe000ed08, 4).readUInt32LE(), 0x24000000);
        assert.strictEqual(memory.read(0x24000020, 8).toString("hex"), "0102030405060708");
        const value = (expression) => mi.command(`-data-evaluate-expression ${quote(expression)}`);
        assert.strictEqual(Number((await value("$msp")).value), 0x20010000);
        assert.strictEqual(Number((await value("$pc")).value), 0x24000008);
        memory.memory.set(0x20000000, 0xff);
        await startup.verify(); // Mutable .data is not evidence of executable identity.
        // Emulate an out-of-band target change and a hook that enabled local readonly substitution.
        memory.memory.set(0x24000008, 0xff);
        await mi.command("-gdb-set trust-readonly-sections on");
        await assert.rejects(startup.verify(), { code: "DEPLOYMENT_RUNTIME_MISMATCH" });
        assert.strictEqual(events.at(-1).body.status, "mismatch");
        const writes = memory.writes.length;
        session.config.attach = true;
        await assert.rejects(startup.start(), { code: "DEPLOYMENT_RUNTIME_MISMATCH" });
        assert.strictEqual(memory.writes.length, writes, "attach never reloads a differing image");
        console.log("Real ARM GDB RAM startup, VTOR/register writes and scoped runtime evidence passed");
    } finally {
        const closed =
            mi.process && mi.process.exitCode === null
                ? new Promise((resolve) => mi.process.once("close", resolve))
                : Promise.resolve();
        await mi.stop();
        await closed;
        await memory.stop();
        await snapshot?.dispose();
        await fs.rm(root, { recursive: true, force: true });
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
