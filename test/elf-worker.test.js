"use strict";

const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { buildElf } = require("./perf/parse-bench");
const { createWorkerElfService } = require("./helpers/elf-service");

(async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-elf-worker-"));
    const file = path.join(temp, "firmware.elf");
    fs.writeFileSync(file, buildElf({ cus: 2, vars: 40, structs: 2, members: 3 }).buf);
    const phases = [];
    const service = createWorkerElfService(file, {
        onChange: (phase, _result, entries) => phases.push([phase, entries?.length || 0])
    });
    try {
        await scenario("Equal-size replacements with preserved mtime invalidate ELF and layout caches", async () => {
            const elf = path.join(temp, "replace");
            const { buildElf32 } = require("./helpers/elf-fixture");
            const { MemoryAnalysisService } = require("../src/services/memoryAnalysisService");
            const publish = (file, bytes) => {
                fs.writeFileSync(file + ".new", bytes);
                fs.utimesSync(file + ".new", 1700000000, 1700000000);
                fs.renameSync(file + ".new", file);
            };
            const layouts = new MemoryAnalysisService({});
            for (const file of [elf + ".map", elf + ".ld"]) {
                publish(file, "alpha");
                assert.equal(layouts.readText(file), "alpha");
                publish(file, "bravo");
                assert.equal(layouts.readText(file), "bravo");
            }
            const { readCompanion, companionsUnchanged } = require("../src/dwarf/files");
            const dwo = elf + ".dwo";
            publish(dwo, "alpha");
            const { identity } = readCompanion({ dwoName: path.basename(dwo) }, elf, 100);
            assert.ok(companionsUnchanged([identity]));
            publish(dwo, "bravo");
            assert.ok(!companionsUnchanged([identity]));
            const file = elf + ".other";
            const firmware = (name) =>
                buildElf32({
                    sections: [{ name: ".data", type: 1, flags: 3, addr: 0x20000000, data: Buffer.alloc(4) }],
                    symbols: [{ name, value: 0x20000000, size: 4, shndx: 1 }]
                });
            for (const options of [{ workerPath: null, dwarf: require("../src/dwarf") }, {}]) {
                const service = createWorkerElfService(file, options);
                try {
                    publish(file, firmware("alpha"));
                    assert.equal((await service.load()).symbols[0].name, "alpha");
                    publish(file, firmware("bravo"));
                    assert.equal((await service.load()).symbols[0].name, "bravo");
                    publish(file, firmware("again"));
                    if (service.workerPath) assert.throws(() => service.read(), { code: "ELF_CHANGED" });
                    assert.equal((await service.load()).symbols[0].name, "again");
                } finally {
                    service.invalidate();
                }
            }
        });
        const partial = await service.load();
        assert.strictEqual(partial.symbols.length, 84);
        assert.ok(phases.some(([phase]) => phase === "symbolsDone"));
        assert.ok(phases.filter(([phase]) => phase === "symbols").every(([, size]) => size <= 1000));
        const ready = await service.ready();
        assert.strictEqual(ready.dwarfReady, true);
        assert.strictEqual(ready.symbols.find((symbol) => symbol.name === "v0_2").typeName, "struct S0_0");
        assert.strictEqual(ready.symbols.find((symbol) => symbol.name === "v0_2").displayName, "v0_2");
        const first = await service.layout("v0_2");
        assert.strictEqual(first.members.length, 3);
        assert.strictEqual(await service.layout("v0_2"), first, "resolved layouts are reused by the service");
        assert.deepStrictEqual(await service.layout("v0_6"), first, "shared types resolve consistently");
        const worker = service.worker;
        const exited = new Promise((resolve) => worker.once("exit", resolve));
        await worker.terminate();
        await exited;
        assert.strictEqual(service.read().symbols.length, 84, "worker failure keeps the symbol list available");
        assert.strictEqual((await service.ready()).dwarfReady, true, "a failed worker can be retried");
        const oldGeneration = service.generation;
        service.invalidate();
        assert.ok(service.generation > oldGeneration);
        assert.strictEqual(service.cache, null);
        const staleLoad = service.load();
        service.invalidate();
        await assert.rejects(staleLoad, /ELF changed/);
        assert.strictEqual(service.cache, null, "stale worker responses must not restore an invalidated ELF");
    } finally {
        service.invalidate();
        fs.rmSync(temp, { recursive: true, force: true });
    }

    await scenario("Abort stalled ELF and DWARF phases, discard late replies and clear timers on retry", async () => {
        const { FakeClock } = require("./helpers/fake-clock");
        const clock = new FakeClock();
        const service = createWorkerElfService(__filename, { clock });
        try {
            const first = service.load();
            const old = service.worker;
            const timeout = assert.rejects(first, { code: "ELF_SYMBOL_BUDGET_EXCEEDED" });
            await clock.advance(9999);
            assert.strictEqual(service.worker, old);
            await clock.advance(1);
            await timeout;
            assert.strictEqual(service.worker, null);
            assert.strictEqual(service.loadIdentity, null);
            assert.strictEqual(clock.tasks.size, 0);
            const retry = service.ready();
            const worker = service.worker;
            old.emit("message", { type: "metadata", elf: { path: "stale" }, warnings: [] });
            assert.strictEqual(service.cache.elf, null);
            worker.emit("message", { type: "metadata", elf: { path: __filename }, warnings: [] });
            assert.strictEqual(clock.tasks.size, 0);
            worker.emit("message", { type: "functionsDone" });
            const dwarfTimeout = assert.rejects(retry, { code: "DWARF_BUDGET_EXCEEDED" });
            await clock.advance(30000);
            await dwarfTimeout;
            assert.strictEqual(service.worker, null);
            const cancelled = service.load();
            service.invalidate();
            await assert.rejects(cancelled, /ELF changed/);
            assert.strictEqual(clock.tasks.size, 0);
        } finally {
            service.invalidate();
        }
    });

    await scenario("Coalesce concurrent ELF loads and recover from worker startup failure", async () => {
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-elf-concurrency-"));
        const file = path.join(temp, "firmware.elf");
        fs.writeFileSync(file, buildElf({ cus: 1, vars: 16, structs: 1, members: 2 }).buf);
        const service = createWorkerElfService(file);
        try {
            const first = service.load();
            const worker = service.worker;
            const results = await Promise.allSettled([first, service.load(), service.ready()]);
            assert.ok(
                results.every((result) => result.status === "fulfilled"),
                JSON.stringify(results)
            );
            assert.strictEqual(service.worker, worker);
            service.invalidate();
            const validWorkerPath = service.workerPath;
            service.workerPath = "invalid-worker-path";
            await assert.rejects(service.load(), { code: "ERR_WORKER_PATH" });
            assert.strictEqual(service.loadIdentity, null);
            service.workerPath = validWorkerPath;
            assert((await service.ready()).dwarfReady);
            await scenario(
                "Coalesce layout requests and promote explicit expansion ahead of queued search",
                async () => {
                    const worker = service.worker;
                    const generation = service.generation;
                    const sent = [];
                    worker.postMessage = (message) => sent.push(message);
                    const background = { generation, background: true };
                    const first = service.layout("v0_2", background);
                    const queued = service.layout("v0_6", background);
                    const searched = service.layout("v0_10", background);
                    const expanded = service.layout("v0_10", { generation });
                    assert.deepStrictEqual(
                        sent.map(({ name }) => name),
                        ["v0_2", "v0_10"]
                    );
                    const layout = { kind: "struct", members: [] };
                    worker.emit("message", { ...sent[1], type: "layoutResult", layout });
                    assert.strictEqual(await searched, layout);
                    assert.strictEqual(await expanded, layout);
                    assert.strictEqual(sent.length, 2);
                    worker.emit("message", { ...sent[0], type: "layoutResult", layout });
                    await first;
                    assert.strictEqual(sent.at(-1).name, "v0_6");
                    const discarded = service.layout("v0_14", background);
                    const outcomes = Promise.allSettled([queued, discarded]);
                    service.invalidate();
                    assert((await outcomes).every(({ reason }) => reason?.code === "ELF_CHANGED"));
                    assert.strictEqual(sent.length, 3);
                    await assert.rejects(service.layout("v0_2", { generation }), { code: "ELF_CHANGED" });
                }
            );
        } finally {
            service.invalidate();
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    await scenario("Retain static layouts when worker runtime graph budgets are exceeded", async () => {
        const { base, composite, fixture, member, pointer, variable } = require("./helpers/dwarf-tree");
        function runtimeFixture(count = 4200) {
            const children = [],
                members = [];
            for (let index = 0; index < count; index++) {
                children.push(pointer("ptr-" + index, "int"));
                members.push(member("field-" + index, "p" + index, "ptr-" + index, index * 4));
            }
            return fixture(
                [
                    [
                        base("int"),
                        ...children,
                        composite("large", "Large", count * 4, members),
                        composite("small", "Small", 4, [member("small-x", "x", "int", 0)]),
                        variable("large", "large"),
                        variable("small", "small", 0x20010000)
                    ]
                ],
                {
                    symbols: [
                        { name: "large", value: 0x20000000, size: count * 4 },
                        { name: "small", value: 0x20010000, size: 4 }
                    ]
                }
            );
        }
        const f = runtimeFixture();
        const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ember-dwarf-runtime-worker-")));
        try {
            const file = path.join(temp, "runtime.elf");
            fs.writeFileSync(file, f.buffer);
            const service = createWorkerElfService(file);
            try {
                const ready = await service.ready();
                const layout = await service.layout("large");
                assert.strictEqual(layout.members.length, 4200, "Worker returns successful static layout");
                assert.strictEqual(layout.runtimeLayout.truncated, true);
                assert.ok(layout.runtimeLayout.types.length <= 4096);
                assert(
                    ready.diagnostics.some((entry) => entry.stage === "runtime-layouts" && entry.symbol === "large")
                );
                assert.strictEqual((await service.layout("small")).members[0].name, "x");
                assert.strictEqual(ready.symbols.find((symbol) => symbol.name === "small").displayName, "small");
            } finally {
                service.invalidate();
            }
        } finally {
            fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    });

    await scenario("Preserve const internal-linkage C++ globals and ARM member pointer widths", async () => {
        const zlib = require("zlib");
        const dwarf = require("../src/dwarf");
        const elf = require("../src/elfSymbols");
        const fixtures = require("./fixtures/cpp-review/elf.json");
        const workerTemporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "emberprobe-cpp-worker-"));
        const file = path.join(workerTemporary, "types.elf");
        fs.writeFileSync(file, zlib.inflateSync(Buffer.from(fixtures.dwarf5, "base64")));
        const service = createWorkerElfService(file, { cacheKey: "test", dwarf });
        try {
            const result = await service.ready();
            const readonly = result.symbols.find((symbol) => symbol.displayName === "readonlyRoot");
            assert.ok(readonly?.isConst, "the worker must bind internal-linkage C++ globals by unique static address");
            const layout = await service.layout(readonly.name);
            assert.ok(elf.expandCompositeLeaves(readonly, layout).every((leaf) => leaf.isConst));
            assert.strictEqual(result.symbols.find((symbol) => symbol.name === "methodPointer").watchType, "u64");
        } finally {
            service.invalidate();
            fs.rmSync(workerTemporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    });

    await scenario("Recover cleanly from post-dwarfReady WASM trap and stalled layout request", async () => {
        const { FakeClock } = require("./helpers/fake-clock");
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-elf-trap-"));
        const file = path.join(temp, "firmware.elf");
        fs.writeFileSync(file, buildElf({ cus: 1, vars: 16, structs: 1, members: 2 }).buf);
        const clock = new FakeClock();
        const service = createWorkerElfService(file, { clock, layoutTimeoutMs: 5000 });
        try {
            const ready = await service.ready();
            assert.ok(ready.workerWasmMemoryBytes > 0, "dwarfReady reports live worker WASM linear memory size");
            const worker1 = service.worker;
            const sent = [];
            worker1.postMessage = (msg) => sent.push(msg);

            // 1. Stalled layout hits the host layout watchdog and tears down the worker cleanly.
            const stalled = service.layout("v0_2", { generation: service.generation });
            assert.strictEqual(sent.length, 1);
            const stalledReject = assert.rejects(stalled, { code: "DWARF_BUDGET_EXCEEDED" });
            await clock.advance(4999);
            const late = assert.rejects(service.layout("v0_5", { generation: service.generation }), {
                code: "DWARF_BUDGET_EXCEEDED"
            });
            assert.strictEqual(service.worker, worker1);
            await clock.advance(1);
            await Promise.all([stalledReject, late]);
            assert.strictEqual(service.worker, null);
            assert.strictEqual(service.loadIdentity, null);
            assert.strictEqual(clock.tasks.size, 0);
            assert.ok(
                ready.diagnostics.some(
                    (d) => d.code === "DWARF_BUDGET_EXCEEDED" && d.stage === "layouts" && /layout time/.test(d.message)
                ),
                "layout watchdog timeout records a structured layouts diagnostic"
            );

            // 2. Service recovers cleanly on retry, then handles a post-dwarfReady dwarfTrapped event without poisoning layoutErrors.
            await service.ready();
            const worker2 = service.worker;
            const sent2 = [];
            worker2.postMessage = (msg) => sent2.push(msg);
            const trappedReq = service.layout("v0_2", { generation: service.generation });
            assert.strictEqual(sent2.length, 1);
            worker2.emit("message", {
                type: "layoutResult",
                id: sent2[0].id,
                name: "v0_2",
                trapped: true,
                error: { code: "DWARF_BUDGET_EXCEEDED", message: "DWARF parser memory budget exceeded" }
            });
            worker2.emit("message", {
                type: "dwarfTrapped",
                diagnostic: {
                    code: "DWARF_BUDGET_EXCEEDED",
                    stage: "layouts",
                    message: "DWARF parser memory budget exceeded"
                }
            });
            await assert.rejects(trappedReq, { code: "DWARF_BUDGET_EXCEEDED" });
            assert.strictEqual(service.worker, null);
            assert.strictEqual(service.layoutErrors.has("v0_2"), false, "trapped worker must not poison layoutErrors");

            // 3. Explicit UI resolveCompositeLayout retry recovers on the first click for the same ELF version,
            // while background prefetch requests from the dead worker still fail with ELF_CHANGED.
            const { ElfViewController } = require("../src/services/elfViewController");
            const { SHARED_ROUTES } = require("../src/controllers/webviewRoutes");
            const viewHost = { _elfService: service };
            viewHost._elfView = new ElfViewController(viewHost);
            const preRecoveryVersion = viewHost._elfView.version(service.cache);
            const preRecoveryGen = service.generation;
            await assert.rejects(
                viewHost._elfView.resolveLayout("v0_2", preRecoveryVersion, {
                    generation: preRecoveryGen,
                    background: true
                }),
                { code: "ELF_CHANGED" }
            );
            // Put the recovered worker back into the post-trap dead state and exercise foreground single-click retry.
            const worker3 = service.worker;
            const sent3 = [];
            worker3.postMessage = (msg) => sent3.push(msg);
            const trappedAgain = assert.rejects(service.layout("v0_2", { generation: service.generation }), {
                code: "DWARF_BUDGET_EXCEEDED"
            });
            worker3.emit("message", {
                type: "dwarfTrapped",
                diagnostic: {
                    code: "DWARF_BUDGET_EXCEEDED",
                    stage: "layouts",
                    message: "DWARF parser memory budget exceeded"
                }
            });
            await trappedAgain;
            const deadGen = service.generation;
            const posted = [];
            await SHARED_ROUTES.resolveCompositeLayout(
                { host: viewHost, post: (msg) => posted.push(msg) },
                { name: "v0_2", version: preRecoveryVersion, generation: deadGen }
            );
            assert.strictEqual(posted.length, 1);
            assert.strictEqual(posted[0].error, undefined);
            assert.strictEqual(posted[0].generation, service.generation);
            assert.ok(posted[0].generation > deadGen);
            assert.strictEqual(posted[0].layout.members.length, 2);
        } finally {
            service.invalidate();
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    await scenario("Do not automatically retry or rebind a failed watch-list batch", async () => {
        const { ElfViewController } = require("../src/services/elfViewController");
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-elf-rebind-"));
        const file = path.join(temp, "firmware.elf");
        fs.writeFileSync(file, buildElf({ cus: 1, vars: 16, structs: 1, members: 2 }).buf);
        let ready = 0;
        const effects = [];
        const host = {
            _context: { workspaceState: { get: () => [{ name: "v0_2" }, { name: "v0_5" }] } },
            _livePanels: new Map(),
            _sampling: { refreshSamplingPlan: () => effects.push("sample") },
            _syncSidebarTarget: () => effects.push("sync")
        };
        const view = new ElfViewController(host);
        view.rebindWatchLists = async () => {
            effects.push("rebind");
        };
        const service = createWorkerElfService(file, {
            onChange(phase, result) {
                if (phase !== "dwarfReady") return;
                if (++ready === 1) {
                    const worker = service.worker;
                    worker.postMessage = () =>
                        setImmediate(() =>
                            worker.emit("message", {
                                type: "dwarfTrapped",
                                diagnostic: {
                                    code: "DWARF_BUDGET_EXCEEDED",
                                    stage: "layouts",
                                    message: "DWARF parser memory budget exceeded"
                                }
                            })
                        );
                }
                view.onElfChange(phase, result);
            }
        });
        host._elfService = service;
        try {
            await service.ready();
            await view.rebindPromise;
            assert.strictEqual(ready, 1);
            assert.strictEqual(service.worker, null);
            assert.deepStrictEqual(effects, []);
            await service.ready();
            await view.rebindPromise;
            assert.strictEqual(ready, 2);
            assert.deepStrictEqual(effects, ["rebind", "sync", "sample"]);
        } finally {
            service.invalidate();
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    await scenario("Keep allocation failures retryable through the Worker protocol", async () => {
        const { EventEmitter } = require("events");
        const { loadModule } = require("./helpers/load-module");
        const bridge = require("../src/elfWasm");
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-elf-alloc-"));
        const file = path.join(temp, "firmware.elf");
        fs.writeFileSync(file, buildElf({ cus: 1, vars: 16, structs: 1, members: 2 }).buf);
        const service = createWorkerElfService(file);
        try {
            const result = await service.ready();
            const port = new EventEmitter();
            const oom = Object.assign(new Error("DWARF parser memory budget exceeded"), {
                wasmOom: true,
                code: "DWARF_BUDGET_EXCEEDED"
            });
            const { run } = loadModule("src/elfWorker.js", {
                "./elfWasm": {
                    ...bridge,
                    invoke(op, ...args) {
                        if (op === bridge.OP.SESSION_LAYOUT) throw oom;
                        return bridge.invoke(op, ...args);
                    }
                }
            });
            port.postMessage = (message) => {
                if (message.entries) port.emit("message", { type: "ack", kind: message.type });
                if (message.type === "layoutResult") service.worker.emit("message", message);
            };
            await run(port, file, service.generation);
            const send = service.worker.postMessage.bind(service.worker);
            service.worker.postMessage = (message) => port.emit("message", message);
            await assert.rejects(service.layout("v0_2"), { code: oom.code });
            assert.strictEqual(service.layoutErrors.size, 0);
            assert.strictEqual(result.dwarfReady, true);
            service.worker.postMessage = send;
            assert.strictEqual((await service.layout("v0_2")).members.length, 2);
            const early = loadModule("src/elfWorker.js", {
                "./elfSymbols": {
                    parseElfSymbols() {
                        throw oom;
                    }
                }
            });
            const errors = [];
            port.postMessage = ({ error }) => errors.push(error.code);
            await early.run(port, file);
            assert.deepStrictEqual(errors, [oom.code]);
        } finally {
            service.invalidate();
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    console.log("ELF worker progressive parsing and lazy layout tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
