"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ManagedOpenOcdSession } = require("../src/liveWatch");
const { compileReadBatches } = require("../src/liveWatchReadPlan");
const { FakeOpenOcdServer } = require("./helpers/fake-openocd-server");
const { buildElf32 } = require("./helpers/elf-fixture");
const benchmark = require("../scripts/measure-sampling-scatter");
const { scenario } = require("./helpers/scenario");

const item = (name, address, size = 4) => ({ name, address, size });
const many = (count, size = 4) =>
    Array.from({ length: count }, (_, index) => item(`v${index}`, 0x20000000 + index * 2048, size));
const scatterCommands = (fake) => fake.commands.filter((cmd) => cmd.startsWith("emberprobe_read_scatter {"));

async function fixture(mode = "standalone", version = "1") {
    const fake = new FakeOpenOcdServer();
    fake.scatterVersion = version;
    await fake.start();
    const session = new ManagedOpenOcdSession({ mode }, {});
    session._scheduleNext = () => {};
    session.tcl.attach(await fake.connect());
    session.tcl.noEchoResponses = true;
    await session._detectScatter();
    return { fake, session };
}

async function close({ fake, session }) {
    await session.stop(50);
    await fake.stop();
}

(async () => {
    await scenario("Explicit scatter diagnostic override never probes or enables acceleration", async () => {
        const session = new ManagedOpenOcdSession({ scatterReads: false }, {});
        session.tcl.probe = () => {
            throw Error("Unexpected scatter probe");
        };
        await session._detectScatter();
        assert.strictEqual(session.scatterReads, false);
    });
    await scenario("A confirmed probe communication failure never enters ordinary fallback", async () => {
        const f = await fixture();
        try {
            let calls = 0;
            f.session.tcl.sendChecked = async () => {
                calls++;
                throw Object.assign(new Error("CMSIS-DAP transfer count mismatch"), {
                    code: "PROBE_COMMUNICATION_FAILED"
                });
            };
            await assert.rejects(f.session._readItems(many(2), 0), { code: "PROBE_COMMUNICATION_FAILED" });
            assert.strictEqual(calls, 1);
            await assert.rejects(f.session._scatterRanges([{ address: 0x20000000, size: 4 }]), {
                code: "PROBE_COMMUNICATION_FAILED"
            });
            assert.strictEqual(calls, 2);
            assert.strictEqual(f.session.scatterReads, true);
        } finally {
            await close(f);
        }
    });
    await scenario("A native scatter error reply prevents fallback before its disconnect log arrives", async () => {
        const { session, fake } = await fixture();
        const disconnects = [];
        session.handlers.onDisconnect = (error) => disconnects.push(error.code);
        try {
            const execute = fake._execute.bind(fake);
            fake._execute = (cmd) => {
                if (!cmd.startsWith("emberprobe_read_scatter {")) return execute(cmd);
                fake.commands.push(cmd);
                return { ok: false, response: "scatter memory read failed (-4)" };
            };
            fake.commands.length = 0;
            const items = many(2);
            await assert.rejects(session._readItems(items, 0), { code: "OPENOCD_TCL_ERROR" });
            await assert.rejects(session._scatterRanges([{ address: items[0].address, size: 4 }]), {
                code: "OPENOCD_TCL_ERROR"
            });
            assert.strictEqual(fake.commands.length, 2, "only the two explicit scatter requests were sent");
            assert.deepStrictEqual(disconnects, [], "the Tcl error alone does not identify a probe disconnect");
            session._handleServerLog("Error: CMSIS-DAP command mismatch. Expected 0x5 received 0x0", {
                line: () => false
            });
            assert.deepStrictEqual(disconnects, ["PROBE_COMMUNICATION_FAILED"]);
            assert.strictEqual(session.stopped, true);
        } finally {
            await close({ session, fake });
        }
    });
    const args = [
        "--openocd",
        "fake",
        "--probe",
        "cmsis-dap.cfg",
        "--target",
        "stm32f4x.cfg",
        "--output",
        "report.json"
    ];
    const options = benchmark.optionsFromArgs([...args, "--addresses", "0x20000000,0x20000100"]);
    assert.deepStrictEqual(
        benchmark.selectItems(options).items.map((entry) => entry.address),
        [0x20000000, 0x20000100]
    );
    assert.strictEqual(benchmark.percentile([5, 1, 3, 4, 2], 0.5), 3);
    assert.strictEqual(benchmark.percentile([], 0.95), null);
    for (const extra of [
        [],
        ["--addresses", "0x20000000", "--elf", "test.elf"],
        ["--unknown", "1"],
        ["--probe"],
        ["--addresses", "0x20000000", "--seconds", "0"],
        ["--addresses", "0x20000000", "--transport", "spi"],
        ["--addresses", "0x20000000", "--layout", "block"],
        ["--elf", "test.elf", "--layout", "spiral"],
        ["--elf", "test.elf", "--block-bytes", "1023"],
        ["--elf", "test.elf", "--rate-hz", "201"],
        ["--addresses", "0x20000000", "--variables", "1.5"],
        ["--addresses", "0x20000000", "--output", "again.json"]
    ])
        assert.throws(() => benchmark.optionsFromArgs([...args, ...extra]));
    assert.throws(() => benchmark.optionsFromArgs(["--addresses", "0x20000000"]), /Missing/);
    for (const addresses of ["0x40000000", "0x20000001", "1234", "0x20000000,0x20000000"])
        assert.throws(() => benchmark.selectItems({ addresses }));
    const savedConfirm = process.env.EMBERPROBE_HIL_CONFIRM;
    delete process.env.EMBERPROBE_HIL_CONFIRM;
    try {
        await assert.rejects(benchmark.main([]), /EMBERPROBE_HIL_CONFIRM=YES/);
    } finally {
        if (savedConfirm !== undefined) process.env.EMBERPROBE_HIL_CONFIRM = savedConfirm;
    }
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-scatter-elf-"));
    try {
        const elf = path.join(directory, "test.elf");
        fs.writeFileSync(
            elf,
            buildElf32({
                sections: [{ name: ".data", flags: 3, addr: 0x20000000, size: 4096 }],
                symbols: Array.from({ length: 10 }, (_, index) => ({
                    name: `ram${index}`,
                    value: 0x20000000 + index * 128,
                    size: 8
                }))
            })
        );
        const selected = benchmark.selectItems({ elf, variables: 4 });
        assert.strictEqual(selected.items.length, 4);
        assert.ok(selected.items.every((entry) => entry.size === 4));
        assert.strictEqual(selected.ramSectionRanges.length, 1);
        assert.throws(() => benchmark.selectItems({ elf, variables: 11 }), /only 10/);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
    for (const version of [null, "", "0", "2", "1\n", "1"]) {
        const f = await fixture("standalone", version);
        try {
            assert.strictEqual(f.session.stats().scatterReads, version === "1");
            assert.strictEqual(f.fake.commands[0], "emberprobe_read_scatter version");
        } finally {
            await close(f);
        }
    }
    for (const mode of ["standalone", "debug"]) {
        const f = await fixture(mode);
        const { fake, session } = f;
        try {
            const items = [item("byte", 0x20000001, 3), item("half", 0x20000102, 2), ...many(20).slice(1)];
            for (const entry of items)
                fake.seed(
                    entry.address,
                    Array.from({ length: entry.size }, (_, index) => (entry.address + index) & 255)
                );
            fake.commands.length = 0;
            const result = await session._readItems(items, 42);
            assert.strictEqual(fake.commands.length, 1, "many non-contiguous groups use one RPC");
            assert.strictEqual(result.ok, items.length);
            assert.match(fake.commands[0], /\{0x20000001 8 3\}/);
            assert.match(fake.commands[0], /\{0x20000102 16 1\}/);
            assert.match(fake.commands[0], / 32 1\}/);
            const transferred = items.reduce((sum, entry) => sum + entry.size, 0);
            assert.strictEqual(session._memoryReadBytes, transferred);
            session.scatterReads = false;
            assert.deepStrictEqual(
                await session._readItems(items, 42),
                result,
                "samples are byte-identical to batches"
            );
            session.scatterReads = true;
            assert.deepStrictEqual(
                (await session.readOnce(items)).map(({ bytes }) => bytes),
                result.samples.map(({ bytes }) => bytes)
            );
            const runtime = {
                ...item("runtime", 0x20010000),
                runtimeLayout: { root: 0, types: [{ kind: "scalar", typeName: "int", byteSize: 4, watchType: "i32" }] },
                runtimeRanges: [{ start: 0x20010000, end: 0x20010100 }]
            };
            fake.seed(runtime.address, [42, 0, 0, 0]);
            fake.commands.length = 0;
            const mixed = await session._readItems([items[2], runtime], 0);
            assert.strictEqual(mixed.samples.find((entry) => entry.name === "runtime").runtimeTree.value, 42);
            assert.ok(
                fake.commands.some((cmd) => /^(?:ocd_)?read_memory /.test(cmd)),
                "runtime reads stay ordinary"
            );
            assert.strictEqual(scatterCommands(fake).length, 1);
            const written = await session.writeAndVerify([{ ...items[2], bytes: [9, 8, 7, 6] }]);
            assert.deepStrictEqual(written.after[0].bytes, [9, 8, 7, 6]);
            assert.strictEqual(written.halted, false);
        } finally {
            await close(f);
        }
    }
    const splitFailure = await fixture();
    try {
        const { session, fake } = splitFailure;
        const execute = fake._execute.bind(fake);
        let calls = 0;
        fake._execute = (cmd) => {
            if (cmd.startsWith("emberprobe_read_scatter {") && ++calls === 2) return { ok: true, response: "bad" };
            return execute(cmd);
        };
        const items = many(5, 1024);
        const result = await session._readItems(items, 0);
        assert.strictEqual(result.ok, 5);
        assert.strictEqual(
            fake.commands.filter((cmd) => /^(?:ocd_)?read_memory /.test(cmd)).length,
            5,
            "a later failed scatter call re-reads every group of the cycle"
        );
        assert.strictEqual(session._memoryReadBytes, 4096 + 5120, "count valid scatter bytes plus fallback transfers");
        session.tcl.sendChecked = async () => {
            throw new Error("unexpected scatter failure");
        };
        session._readBatchBytes = async (batch) => batch.map((unit) => new Array(unit.byteCount).fill(0));
        assert.strictEqual((await session._readItems(items, 0)).ok, 5, "ordinary errors also fall back");
    } finally {
        await close(splitFailure);
    }
    await scenario("Scatter avoids gap transfers and recompiles the ordinary fallback plan", async () => {
        const widened = await fixture();
        try {
            const { session, fake } = widened;
            session.setWatch(
                [item("a", 0x20000001, 3), item("b", 0x20000024)],
                [{ start: 0x20000000, end: 0x20000100 }]
            );
            fake.seed(0x20000000, [9, 1, 2, 3]);
            fake.seed(0x20000024, [4, 5, 6, 7]);
            const scatterPlan = session._getReadBatches(session.watch);
            const results = await session._readItems(session.watch, 0);
            assert.strictEqual(results.ok, 2);
            assert.strictEqual(session._memoryReadBytes, 8, "only RAM word widening adds bytes");
            assert.match(scatterCommands(fake)[0], /\{0x20000000 32 1\} \{0x20000024 32 1\}/);
            assert.deepStrictEqual(
                results.samples.map((s) => s.bytes),
                [
                    [1, 2, 3],
                    [4, 5, 6, 7]
                ]
            );
            const execute = fake._execute.bind(fake);
            fake._execute = (cmd) =>
                cmd.startsWith("emberprobe_read_scatter {")
                    ? { ok: false, response: "EMBERPROBE_SCATTER_UNSUPPORTED" }
                    : execute(cmd);
            assert.deepStrictEqual(await session._readItems(session.watch, 0), results);
            assert.strictEqual(session.scatterReads, false);
            assert.ok(fake.commands.includes("ocd_read_memory 0x20000000 32 10"));
            assert.strictEqual(session._memoryReadBytes, 48, "the same cycle uses the ordinary plan");
            const ordinaryPlan = session._getReadBatches(session.watch);
            assert.notStrictEqual(ordinaryPlan, scatterPlan);
            assert.strictEqual(ordinaryPlan[0][0].byteCount, 40);
            fake._execute = execute;
            session.scatterReads = true;
            assert.strictEqual(
                session._getReadBatches(session.watch),
                scatterPlan,
                "cache is keyed by read capability"
            );
            assert.deepStrictEqual(await session._readItems(session.watch, 0), results);
        } finally {
            await close(widened);
        }
    });
    await scenario("The fallback plan accounts for runtime reads already made in a debug cycle", async () => {
        const { session, fake } = await fixture("debug");
        try {
            const runtime = { ...item("runtime", 0x20000800), runtimeLayout: {} };
            const fixed = [item("a", 0x20000000), item("b", 0x20000010)];
            session.setWatch(fixed, [{ start: 0x20000000, end: 0x20000100 }]);
            session._sampleRuntimeItem = async (_item, _guard, budget) => {
                budget.bytes += 4088;
                budget.commands += 30;
                return {};
            };
            fake.scatterFailures = 1;
            assert.strictEqual((await session._readItems([...fixed, runtime], 0)).ok, 3);
            assert.strictEqual(session._memoryReadBytes, 8, "the fallback cannot spend bytes on the gap");
            assert.ok(fake.commands.some((cmd) => cmd.startsWith("join [list")));

            // Word widening can split an existing 1024 B range. Keep the last command slot for the fixed read.
            const wide = item("wide", 0x20000001, 1024);
            session.setWatch([wide], [{ start: 0x20000000, end: 0x20000800 }]);
            const fallback = session._getReadBatches([wide], 4, false, 31).flat();
            assert.deepStrictEqual(
                fallback.map(({ start, byteCount }) => [start, byteCount]),
                [[wide.address, 1024]]
            );
        } finally {
            await close({ session, fake });
        }
    });
    await scenario("Scatter retains word-sized gap coalescing within RAM and debug budgets", async () => {
        const f = await fixture("debug");
        try {
            const { session } = f;
            const items = [item("a", 0x20000000), item("b", 0x20000008), item("c", 0x20000018)];
            session.setWatch(items, [{ start: 0x20000000, end: 0x20000100 }]);
            assert.deepStrictEqual(
                session
                    ._getReadBatches(items)
                    .flat()
                    .map((g) => g.byteCount),
                [12, 4]
            );
            assert.deepStrictEqual(
                session
                    ._getReadBatches(items.slice(0, 2), 4088)
                    .flat()
                    .map((g) => g.byteCount),
                [4, 4]
            );
            session.setWatch(items, [
                { start: 0x20000000, end: 0x20000004 },
                { start: 0x20000008, end: 0x20000100 }
            ]);
            assert.deepStrictEqual(
                session
                    ._getReadBatches(items)
                    .flat()
                    .map((g) => g.byteCount),
                [4, 4, 4]
            );
        } finally {
            await close(f);
        }
    });
    for (const [items, segmentCounts] of [
        [many(65), [64, 1]],
        [many(5, 1024), [4, 1]],
        [[item("large", 0x20000000, 9000)], [4, 4, 1]]
    ]) {
        const f = await fixture();
        try {
            const { session, fake } = f;
            const result = await session._readItems(items, 0);
            assert.strictEqual(result.ok, items.length);
            assert.deepStrictEqual(
                scatterCommands(fake).map((cmd) => [...cmd.matchAll(/\{/g)].length),
                segmentCounts
            );
            assert.strictEqual(
                session._memoryReadBytes,
                items.reduce((sum, entry) => sum + entry.size, 0)
            );
            assert.ok(
                compileReadBatches(items)
                    .flat()
                    .every((unit) => unit.byteCount <= 1024)
            );
        } finally {
            await close(f);
        }
    }
    for (const invalid of [
        "",
        "00000000",
        "00000000\n00000000\n",
        "00000000\r\n00000000",
        "FFFFFFFF\n00000000",
        "zzzzzzzz\n00000000",
        "0000000\n00000000"
    ]) {
        const f = await fixture();
        try {
            const items = many(2);
            f.fake.scatterReply = invalid;
            const result = await f.session._readItems(items, 0);
            assert.strictEqual(result.ok, 2, "malformed replies fall back in the same cycle");
            assert.ok(f.fake.commands.some((cmd) => cmd.startsWith("join [list")));
            assert.strictEqual(f.session._scatterFailures, 1);
            assert.strictEqual(f.session.scatterReads, true);
        } finally {
            await close(f);
        }
    }
    const f = await fixture();
    try {
        const { session, fake } = f;
        const items = many(2);
        fake.scatterFailures = 2;
        await session._readItems(items, 0);
        await session._readItems(items, 0);
        assert.strictEqual(session._scatterFailures, 2);
        await session._readItems(items, 0);
        assert.strictEqual(session._scatterFailures, 0, "successful cycle resets the failure streak");
        fake.scatterFailures = 3;
        for (let i = 0; i < 3; i++) assert.strictEqual((await session._readItems(items, 0)).ok, 2);
        assert.strictEqual(session.stats().scatterReads, false);
        const before = scatterCommands(fake).length;
        await session._readItems(items, 0);
        assert.strictEqual(scatterCommands(fake).length, before);

        session.scatterReads = true;
        const execute = fake._execute.bind(fake);
        fake._execute = (cmd) =>
            cmd.startsWith("emberprobe_read_scatter {")
                ? { ok: false, response: "EMBERPROBE_SCATTER_UNSUPPORTED: HLA" }
                : execute(cmd);
        assert.strictEqual((await session._readItems(items, 0)).ok, 2);
        assert.strictEqual(session.scatterReads, false);

        session.scatterReads = true;
        fake._execute = (cmd) => {
            if (
                cmd.startsWith("emberprobe_read_scatter {") ||
                cmd.startsWith("join [list") ||
                /read_memory 0x20000000 /.test(cmd)
            )
                return { ok: false, response: "bad address" };
            return execute(cmd);
        };
        const partial = await session._readItems(items, 0);
        assert.strictEqual(partial.ok, 1, "fallback isolates the failing group");
        assert.strictEqual(partial.samples[0].bytes, null);
        assert.strictEqual(partial.samples[0].diagnostic.code, "OPENOCD_MEMORY_RESPONSE_ERROR");
        assert.deepStrictEqual(partial.samples[1].bytes, [0, 0, 0, 0]);
    } finally {
        await close(f);
    }
    const late = await fixture("standalone", "1");
    try {
        const { session, fake } = late;
        const execute = fake._execute.bind(fake);
        let examined = false;
        fake._execute = (cmd) =>
            cmd === "emberprobe_read_scatter version" && !examined
                ? { ok: false, response: "EMBERPROBE_SCATTER_UNSUPPORTED: examined Cortex-M MEM-AP required" }
                : execute(cmd);
        await session._detectScatter();
        assert.strictEqual(session.scatterReads, false, "an unexamined target refuses at connect");
        examined = true;
        session.setWatch([item("a", 0x20000000), item("b", 0x20001000)]);
        await session._sampleTick();
        assert.strictEqual(session.scatterReads, true, "a target examined after connect enables scatter once");
        const versions = fake.commands.filter((cmd) => cmd === "emberprobe_read_scatter version").length;
        await session._sampleTick();
        assert.strictEqual(scatterCommands(fake).length, 1, "the next cycle uses one scatter RPC");
        assert.strictEqual(
            fake.commands.filter((cmd) => cmd === "emberprobe_read_scatter version").length,
            versions,
            "the re-check runs only once"
        );
    } finally {
        await close(late);
    }
    const debug = await fixture("debug");
    try {
        const { session, fake } = debug;
        await assert.rejects(session.readOnce(many(33)), { code: "LIVE_READ_BUDGET_EXCEEDED" });
        await assert.rejects(session.readOnce([item("big", 0x20000000, 4097)]), { code: "LIVE_READ_BUDGET_EXCEEDED" });
        assert.strictEqual(scatterCommands(fake).length, 0, "budgets checked before any scatter RPC");
        const guard = { targetEpoch: session.targetEpoch, deadline: Date.now() + 1000 };
        const checked = session.tcl.sendChecked.bind(session.tcl);
        session.tcl.sendChecked = async (cmd) => {
            const result = await checked(cmd);
            session.targetEpoch++;
            return result;
        };
        await assert.rejects(session._readItems(many(2), 0, guard), { code: "LIVE_READ_CANCELLED" });
        assert.strictEqual(scatterCommands(fake).length, 1, "cancellation never falls back");
        session.tcl.sendChecked = checked;
        await assert.rejects(session._readItems(many(2), 0, { targetEpoch: session.targetEpoch, deadline: 1 }), {
            code: "LIVE_READ_BUDGET_EXCEEDED"
        });
    } finally {
        await close(debug);
    }
    const stalePlan = await fixture();
    try {
        const { session, fake } = stalePlan;
        const itemObj = { name: "ptr", address: 0x20000000, size: 4, runtimeLayout: { root: 0, types: [] } };
        session._runtimePlans.set(itemObj, [{ address: 0x20000100, size: 4, descriptor: true }]);
        const execute = fake._execute.bind(fake);
        fake._execute = (cmd) =>
            cmd.startsWith("emberprobe_read_scatter {")
                ? { ok: false, response: "scatter memory read failed (-4)" }
                : execute(cmd);
        await assert.rejects(
            session._sampleRuntimeItem(itemObj, null, { bytes: 0, commands: 0, deadline: Date.now() + 1000 }),
            /scatter memory read failed/
        );
        assert.strictEqual(session._runtimePlans.has(itemObj), false, "faulting prefetch plan is evicted");
    } finally {
        await close(stalePlan);
    }
    for (const detection of [false, true]) {
        const f = await fixture();
        try {
            f.session.tcl.rpcTimeoutMs = 30;
            f.fake.timeoutNext = true;
            if (detection) {
                await f.session._detectScatter();
                assert.strictEqual(f.session.scatterReads, false);
                assert.strictEqual(f.session.connectionFailed, false, "lost capability probe is non-fatal");
                assert.strictEqual(f.session.tcl.socket, null, "ambiguous capability FIFO is discarded");
            } else {
                await assert.rejects(f.session._readItems(many(2), 0), { code: "OPENOCD_RPC_TIMEOUT" });
                assert.strictEqual(f.session.connectionFailed, true, "acquisition timeout retains fatal handling");
            }
        } finally {
            await close(f);
        }
    }
    const { DCACHE_PROBE_CMD, parseDcacheProbe } = require("../src/openocdProcess");
    assert.deepStrictEqual(
        parseDcacheProbe(
            "EP_DCACHE:0x00070200:L1 I-Cache: line length 32, associativity 4, num sets 128, cache size 16 KBytes\n" +
                "L1 D-Cache: line length 32, associativity 4, num sets 128, cache size 16 KBytes\n"
        ),
        { enabled: true, sizeKb: 16 }
    );
    assert.deepStrictEqual(
        parseDcacheProbe(
            "EP_DCACHE:0x00060200:L1 D-Cache: line length 32, associativity 4, num sets 128, cache size 16 KBytes\n"
        ),
        { enabled: false, sizeKb: null }
    );
    assert.deepStrictEqual(parseDcacheProbe("EP_DCACHE:NONE"), { enabled: false, sizeKb: null });
    assert.deepStrictEqual(parseDcacheProbe(""), { enabled: false, sizeKb: null });

    const dcache = await fixture();
    try {
        const execute = dcache.fake._execute.bind(dcache.fake);
        let reply =
            "EP_DCACHE:0x00070200:L1 D-Cache: line length 32, associativity 4, num sets 128, cache size 32 KBytes";
        dcache.fake._execute = (cmd) => (cmd === DCACHE_PROBE_CMD ? { ok: true, response: reply } : execute(cmd));
        await dcache.session._detectDcache();
        assert.strictEqual(dcache.session.stats().dcacheEnabled, true);
        assert.strictEqual(dcache.session.stats().dcacheSizeKb, 32);

        reply = "EP_DCACHE:0x00020200:L1 D-Cache: line length 32, associativity 4, num sets 128, cache size 32 KBytes";
        await dcache.session._detectDcache();
        assert.strictEqual(dcache.session.stats().dcacheEnabled, false);
        assert.strictEqual(dcache.session.stats().dcacheSizeKb, null);

        dcache.session.tcl.rpcTimeoutMs = 30;
        dcache.fake.timeoutNext = true;
        await dcache.session._detectDcache();
        assert.strictEqual(dcache.session.stats().dcacheEnabled, false);
        assert.strictEqual(dcache.session.connectionFailed, false, "lost D-Cache probe is non-fatal");
    } finally {
        await close(dcache);
    }
    console.log("Sampling scatter detection, limits, fallback and guard tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
