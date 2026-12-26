"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { waitFor } = require("./helpers/wait");
const { writeLoadableElf } = require("./helpers/stldr-fixture");
const { RuntimeVerifier, runtimeSections } = require("../src/debug/runtimeVerifier");
const { EmberDebugSession } = require("../src/debug/session");

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ep-runtime-"));
    try {
        const file = path.join(tmp, "runtime.elf");
        const address = 0x08001000;
        const data = Buffer.alloc(4100, 0x33);
        writeLoadableElf(file, [
            { address, data },
            { address: 0x20000000, data: Buffer.alloc(8), flags: 6 }
        ]);
        const clock = new FakeClock();
        const reads = [];
        const events = [];
        const session = new EmberDebugSession({
            mi: Object.assign(new EventEmitter(), {
                command: async (cmd) => {
                    reads.push(cmd);
                    if (!cmd.startsWith("-data-read-memory-bytes")) return {};
                    const [, begin, size] = cmd.split(" ");
                    const offset = Number(begin) - address;
                    assert(offset >= 0 && offset + Number(size) <= data.length);
                    return {
                        memory: [{ begin, contents: data.subarray(offset, offset + Number(size)).toString("hex") }]
                    };
                }
            })
        });
        session.sendEvent = (e) => events.push(e);
        session.ready = true;
        const verifier = new RuntimeVerifier(session, clock);
        session.runtimeVerifier = verifier;
        await verifier.prepare(file);
        const status = () => events.filter((e) => e.event === "emberprobe.firmwareConsistency").at(-1)?.body;
        await scenario(
            "A visible stop verifies bounded immutable bytes and resume invalidates the result",
            async () => {
                session.onRecord({ kind: "*", class: "stopped", data: { "thread-id": "1", reason: "breakpoint-hit" } });
                await waitFor(() => status()?.status === "match");
                assert.strictEqual(status().checkedBytes, 4100);
                assert.deepStrictEqual(
                    reads.filter((c) => c.startsWith("-data-read")),
                    ["-data-read-memory-bytes 0x8001000 4096", "-data-read-memory-bytes 0x8002000 4"]
                );
                assert.ok(reads.includes("-gdb-set trust-readonly-sections off"));
                assert.ok(reads.some((c) => c.includes("maintenance flush dcache")));
                session.onRecord({ kind: "*", class: "running", data: {} });
                assert.strictEqual(status().status, "unknown");
                assert.strictEqual(await verifier.verify(), undefined);
                session.running = false;
            }
        );
        await scenario(
            "Writable data, invalid mappings, MMIO and unbound external sections never establish a match",
            async () => {
                const ext = path.join(tmp, "external.elf");
                for (const [addr, flags] of [
                    [0x20000000, 6],
                    [0x40000000, 5],
                    [0x90000000, 5]
                ]) {
                    writeLoadableElf(ext, [{ address: addr, data, flags }]);
                    assert.throws(() => runtimeSections(fs.readFileSync(ext)));
                }
                assert.strictEqual(
                    runtimeSections(fs.readFileSync(ext), { base: 0x90000000, end: 0x90010000 }).length,
                    1
                );
                await verifier.prepare(ext);
                assert.strictEqual(await verifier.verify(), undefined);
                assert.strictEqual(status().status, "unknown");
                await verifier.prepare(file);
            }
        );
        await scenario(
            "Short reads, changed epochs, writes, timeout and a rebuilt ELF never leave stale runtime proof",
            async () => {
                const cmd = session.mi.command;
                for (const action of ["short", "epoch", "write", "timeout", "rebuild"]) {
                    const before = events.length;
                    session.mi.command = async (command) => {
                        const result = await cmd(command);
                        if (command.startsWith("-data-read")) {
                            if (action === "short") return { memory: [] };
                            if (action === "epoch") session.executionEpoch++;
                            if (action === "write") verifier.invalidate();
                            if (action === "timeout") await clock.advance(120001);
                            if (action === "rebuild") fs.appendFileSync(file, "!");
                        }
                        return result;
                    };
                    await verifier.verify();
                    assert.strictEqual(status().status, "unknown");
                    assert.ok(!events.slice(before).some((e) => e.body?.status === "match"), action);
                }
            }
        );
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
