"use strict";

const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const { loadProvider } = require("./helpers/load-provider");
const { ElfService } = require("../src/services/elfService");
const elfSymbols = require("../src/elfSymbols");
const { writePlan } = require("../src/services/agentPlans");

(async () => {
    const Provider = loadProvider();
    const provider = Object.create(Provider.prototype);
    let planned = false;
    provider._elfService = {
        ready: async () => {
            throw Object.assign(new Error("DWARF type information is unavailable"), { code: "DWARF_PARSE_FAILED" });
        }
    };
    // Planning starts by reading the ELF symbols.
    provider.readElfSymbols = () => {
        planned = true;
        throw new Error("planned");
    };
    await assert.rejects(provider._writes.writeAgentVariables({ values: [{ name: "value", value: 1 }] }), {
        code: "DWARF_PARSE_FAILED"
    });
    assert.strictEqual(planned, false, "writes must stop before planning when DWARF is unavailable");
    provider.readElfSymbols = () => ({
        elf: { path: "missing" },
        symbols: [
            { name: "flag", address: 0x20000000, size: 1, watchType: "u8", hasDwarfWriteType: true, isBoolean: true },
            {
                name: "group",
                address: 0x20000001,
                size: 1,
                isComposite: true,
                compositeLayout: {
                    kind: "struct",
                    byteSize: 1,
                    members: [{ name: "enabled", offset: 0, byteSize: 1, watchType: "u8", isBoolean: true }]
                }
            }
        ]
    });
    for (const name of ["flag", "group.enabled"])
        assert.throws(() => writePlan([{ name, value: 2 }], () => provider.readElfSymbols()), {
            code: "INVALID_WRITE_VALUE"
        });
    // Booleans still encode for boolean targets; the missing RAM sections reject the address afterwards.
    for (const value of [1, true, false])
        assert.throws(() => writePlan([{ name: "flag", value }], () => provider.readElfSymbols()), {
            code: "WRITE_NOT_ALLOWED"
        });
    for (const value of [null, ""])
        assert.throws(() => writePlan([{ name: "flag", value }], () => provider.readElfSymbols()), {
            code: "INVALID_WRITE_VALUE"
        });
    const CachedProvider = loadProvider(
        {},
        {
            fs: { readFileSync: () => assert.fail("write planning must reuse cached ELF sections") },
            "./elfSymbols": {
                ...elfSymbols,
                parseElfSections: () => assert.fail("write planning must not reparse sections")
            }
        }
    );
    const cached = Object.create(CachedProvider.prototype);
    let stat = { mtimeMs: 10, size: 64 * 1024 * 1024 };
    const service = new ElfService({
        context: { workspaceState: { get: () => "firmware.elf" } },
        cacheKey: "elf",
        fs: { statSync: () => stat },
        cleanPath: (value) => value,
        workerPath: "unused-worker.js"
    });
    const result = {
        elf: { path: "firmware.elf", ...stat, sha256: "cached-identity" },
        memory: {
            sections: [
                { name: ".data", flags: 3, addr: 0x20000000, size: 16 },
                { name: ".bss", flags: 3, addr: 0x20000020, size: 16 },
                { name: ".rodata", flags: 2, addr: 0x20000040, size: 16 },
                { name: ".unallocated", flags: 1, addr: 0x20000060, size: 16 },
                { name: ".empty", flags: 3, addr: 0x20000080, size: 0 }
            ]
        },
        symbols: [0, 0x20, 0x40, 0x60, 0x80].map((offset, i) => ({
            name: "value" + i,
            address: 0x20000000 + offset,
            size: 4,
            watchType: "u32",
            hasDwarfWriteType: true
        }))
    };
    service.cache = result;
    service.symbolsStamp = require("../src/fileStamp").fileStamp(stat);
    cached._elfService = service;
    cached.readElfSymbols = () => service.read();
    for (const name of ["value0", "value1"]) {
        const plan = writePlan([{ name, value: 42 }], () => cached.readElfSymbols());
        assert.strictEqual(plan.elfResult, result, "the plan retains the same identity-checked ELF result");
        assert.strictEqual(plan.items[0].value, 42);
        assert.strictEqual(plan.items[0].address, result.symbols.find((symbol) => symbol.name === name).address);
    }
    for (const name of ["value2", "value3", "value4"])
        assert.throws(() => writePlan([{ name, value: 42 }], () => cached.readElfSymbols()), {
            code: "WRITE_NOT_ALLOWED"
        });
    const memory = result.memory;
    delete result.memory;
    assert.throws(() => writePlan([{ name: "value0", value: 42 }], () => cached.readElfSymbols()), {
        code: "WRITE_NOT_ALLOWED"
    });
    result.memory = memory;
    stat = { ...stat, mtimeMs: 11 };
    service.load = async () => {};
    assert.throws(() => writePlan([{ name: "value0", value: 42 }], () => cached.readElfSymbols()), {
        code: "ELF_CHANGED"
    });

    // Write targets: exact names, no pointer storage, no overlapping items, bounded batches,
    // and the RAM range check covers every encoded byte.
    const hardened = Object.create(Provider.prototype);
    hardened.readElfSymbols = () => ({
        elf: { path: "hardened.elf", sha256: "hardened" },
        memory: { sections: [{ name: ".data", flags: 3, addr: 0x20000000, size: 0x40 }] },
        symbols: [
            { name: "speed", address: 0x20000000, size: 4, watchType: "u32", hasDwarfWriteType: true },
            { name: "speed_low", address: 0x20000002, size: 2, watchType: "u16", hasDwarfWriteType: true },
            { name: "handle", address: 0x20000008, size: 4, watchType: "u32", isPointer: true },
            {
                name: "motor",
                address: 0x20000010,
                size: 8,
                isComposite: true,
                compositeLayout: {
                    kind: "struct",
                    byteSize: 8,
                    members: [
                        { name: "rpm", offset: 0, byteSize: 4, watchType: "f32" },
                        {
                            name: "bus",
                            offset: 4,
                            byteSize: 4,
                            watchType: "u32",
                            isPointer: true,
                            pointerTarget: "data"
                        }
                    ]
                }
            },
            {
                name: "tail",
                address: 0x2000003c,
                size: 4,
                isComposite: true,
                compositeLayout: {
                    kind: "struct",
                    byteSize: 4,
                    members: [{ name: "wide", offset: 2, byteSize: 2, watchType: "u32" }]
                }
            }
        ]
    });
    const hardenedPlan = (values) => writePlan(values, () => hardened.readElfSymbols());
    assert.strictEqual(hardenedPlan([{ name: "motor.rpm", value: 1.5 }]).items[0].address, 0x20000010);
    assert.throws(
        () => hardenedPlan([{ name: "SPEED", value: 1 }]),
        (error) => error.code === "VARIABLE_NOT_FOUND" && error.details.candidates.some((c) => c.name === "speed"),
        "writes never resolve a case-folded name"
    );
    for (const name of ["handle", "motor.bus"])
        assert.throws(
            () => hardenedPlan([{ name, value: 0 }]),
            { code: "WRITE_NOT_ALLOWED" },
            `${name} is pointer storage`
        );
    assert.throws(
        () =>
            hardenedPlan([
                { name: "speed", value: 1 },
                { name: "speed_low", value: 2 }
            ]),
        { code: "DUPLICATE_VARIABLE" },
        "aliased or overlapping targets cannot share one batch"
    );
    assert.throws(() => hardenedPlan(Array.from({ length: 65 }, (_, index) => ({ name: `v${index}`, value: 0 }))), {
        code: "INVALID_PARAMS"
    });
    assert.throws(
        () => hardenedPlan([{ name: "tail.wide", value: 1 }]),
        { code: "WRITE_NOT_ALLOWED" },
        "four encoded bytes at the section end exceed the writable range"
    );
    for (const remember of ["false", 0, "true"])
        await assert.rejects(
            hardened._writes.writeAgentVariables({ values: [{ name: "speed", value: 1 }], remember }),
            {
                code: "INVALID_PARAMS"
            }
        );

    const symbols = [
        { name: "raw", displayName: "app::value" },
        { name: "app::value", displayName: "other" },
        { name: "raw2", displayName: "ambiguous" },
        { name: "raw3", displayName: "ambiguous" }
    ];
    const firstIndex = cached._symbolNameIndex(symbols);
    assert.strictEqual(firstIndex.get("app::value"), symbols[1], "raw symbol identity takes precedence over aliases");
    assert.strictEqual(firstIndex.has("ambiguous"), false);
    assert.strictEqual(cached._symbolNameIndex(symbols), firstIndex, "unchanged symbol arrays reuse the index");
    symbols.push({ name: "new", displayName: "new::value" });
    const larger = cached._symbolNameIndex(symbols);
    assert.notStrictEqual(larger, firstIndex);
    assert.strictEqual(larger.get("new::value"), symbols[4]);
    const changed = { symbols, elf: { sha256: "new-identity" }, warnings: [] };
    cached._livePanels = new Map();
    symbols[0].displayName = "enriched::value";
    cached._elfView.onElfChange("types", changed, [symbols[0]]);
    const enriched = cached._symbolNameIndex(symbols);
    assert.notStrictEqual(enriched, larger, "in-place DWARF display-name enrichment invalidates the cache");
    assert.strictEqual(enriched.get("enriched::value"), symbols[0]);
    cached._elfView.hydrateSelectedLayouts = async () => {};
    cached._elfView.rebindWatchLists = async () => {};
    cached._syncSidebarTarget = () => {};
    cached._sampling.refreshSamplingPlan = async () => {};
    cached._elfView.onElfChange("dwarfReady", changed);
    await cached._elfView.rebindPromise;
    assert.notStrictEqual(cached._symbolNameIndex(symbols), enriched, "DWARF completion also invalidates the index");

    await scenario("Send the type layouts of restored nested watches before rebinding them", async () => {
        const owner = { name: "drive", isComposite: true };
        const layout = { kind: "struct", typeName: "Drive", byteSize: 16, members: [] };
        const sidebar = [];
        const graph = [];
        const host = Object.create(loadProvider().prototype);
        host._context = { workspaceState: { get: () => [{ name: "drive.axes[0].speed" }] } };
        host._elfService = {
            generation: 3,
            symbolByName: new Map([[owner.name, owner]]),
            layout: async () => layout
        };
        host._webviewView = { webview: { postMessage: (message) => sidebar.push(message) } };
        host._livePanels = new Map([[1, { ready: true, watchKey: "graph", post: (message) => graph.push(message) }]]);
        host._elfView.rebindWatchLists = async () => {
            assert.strictEqual(sidebar.at(-1).layout, layout);
            assert.strictEqual(graph.at(-1).layout, layout);
        };
        host._syncSidebarTarget = () => {};
        host._syncGraphTarget = () => {};
        host._sampling.refreshSamplingPlan = async () => {};
        host._elfView.onElfChange("dwarfReady", { symbols: [owner], elf: { sha256: "cold" }, warnings: [] });
        await host._elfView.rebindPromise;
        for (const messages of [sidebar, graph])
            assert.deepStrictEqual(messages.slice(1), [
                { type: "compositeLayoutResult", name: owner.name, version: "cold", generation: 3, layout }
            ]);
    });

    await scenario("Publish the final split-DWARF identity to both pickers on cold load", async () => {
        const host = Object.create(loadProvider().prototype);
        const sidebar = [];
        const graph = [];
        const result = { symbols: [{ name: "drive", isComposite: true }], elf: { sha256: "main" }, warnings: [] };
        const layout = { kind: "struct", members: [] };
        host._elfService = { generation: 4, cache: result, ready: async () => result, layout: async () => layout };
        host._watchLists = { invalidate() {} };
        host._webviewView = { webview: { postMessage: (message) => sidebar.push(message) } };
        host._livePanels = new Map([[1, { ready: true, post: (message) => graph.push(message) }]]);
        host._elfView.hydrateSelectedLayouts = host._elfView.rebindWatchLists = async () => {};
        host._syncSidebarTarget = host._syncGraphTarget = () => {};
        host._sampling.refreshSamplingPlan = async () => {};
        host._elfView.onElfChange("metadata", result);
        result.companions = [{ sha256: "dwo" }];
        result.dwarfReady = true;
        host._elfView.onElfChange("dwarfReady", result);
        await host._elfView.rebindPromise;
        for (const messages of [sidebar, graph]) {
            assert.strictEqual(messages[0].version, "main");
            const reset = messages.findLast((message) => message.type.endsWith("Reset"));
            assert.strictEqual(reset.version, "main:dwo");
            assert.strictEqual(reset.generation, 4);
            assert.strictEqual(messages.at(-1).version, reset.version);
            assert.ok(messages.at(-1).type.endsWith("TypesDone"));
            assert.strictEqual(await host._elfView.resolveLayout("drive", reset.version, reset), layout);
        }
        result.companions = [{ sha256: "replacement" }];
        await assert.rejects(host._elfView.resolveLayout("drive", "main:dwo", { generation: 4 }), {
            code: "ELF_CHANGED"
        });
        await assert.rejects(host._elfView.resolveLayout("drive", "main:replacement", { generation: 3 }), {
            code: "ELF_CHANGED"
        });
    });

    await scenario("Reject bitfield write plans", async () => {
        const symbol = { name: "sensor", address: 0x20000000, size: 4 };
        const layout = {
            kind: "struct",
            byteSize: 4,
            members: [{ name: "x", offset: 0, byteSize: 4, watchType: "u32" }]
        };
        const Provider = loadProvider();
        const provider = Object.create(Provider.prototype);
        provider._elfService = { invalidate() {} };
        provider.readElfSymbols = () => ({
            elf: { path: "missing" },
            symbols: [
                {
                    ...symbol,
                    isComposite: true,
                    compositeLayout: { ...layout, members: [{ ...layout.members[0], bitSize: 4, bitOffset: 0 }] }
                }
            ]
        });
        assert.throws(
            () => writePlan([{ name: "sensor.x", value: 1 }], () => provider.readElfSymbols()),
            /Bitfield writes/
        );
    });

    await scenario("Reject unconfirmed or changed-image writes after chat confirmation", async () => {
        const { ProbeCoordinator } = require("../src/probeCoordinator");
        const { SamplingCoordinator } = require("../src/services/samplingCoordinator");
        const { DebugLifecycle } = require("../src/services/debugLifecycle");
        function providerFixture() {
            const sessions = [],
                statuses = [];
            class Session {
                constructor(_options, events) {
                    this.events = events;
                    sessions.push(this);
                }
                setWatch() {}
                setSamplingEnabled(value) {
                    this.enabled = value;
                }
                async start() {
                    this.started = true;
                }
                async stop() {
                    return true;
                }
            }
            const P = loadProvider(
                { debug: {}, workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) } },
                { "./liveWatch": { ManagedOpenOcdSession: Session } }
            );
            const p = Object.create(P.prototype);
            Object.assign(p, {
                _probeCoordinator: new ProbeCoordinator(),
                _samplingCoordinator: new SamplingCoordinator(),
                _probeConnectionService: { prepare: async () => ({}) },
                _debugBridge: { setIntent() {}, agentStatus: () => ({ state: "inactive" }) },
                _context: { workspaceState: { get: () => "configured" } },
                _commandContext: () => ({}),
                _t: (key) => key,
                _resolveTclPort: async () => 1234,
                _resolveOpenOcdPath: async () => "fake",
                _postConsumerStatuses: (status) => statuses.push(status),
                _postLive() {}
            });
            Object.assign(p._agentOps, { _postSampling() {} });
            Object.assign(p.debugLaunch, { lifecycle: new DebugLifecycle() });
            Object.assign(p._sampling, {
                consumers: new Set(),
                setIntervalMs() {},
                handleRawSamples: () => {
                    throw Error("Late sample accepted");
                }
            });
            Object.assign(p._sampling, { activeReadPlan: () => [{ name: "tick", address: 0x20000000, size: 4 }] });
            return { p, sessions, statuses };
        }
        const variable = providerFixture().p;
        let identity = "before",
            attemptedWrites = 0;
        variable._elfView.prepareLayouts = async () => {};
        variable.readElfSymbols = () => ({
            elf: { path: "firmware.elf", sha256: identity },
            symbols: [{ name: "x", address: 0x20000000, size: 4, watchType: "u32", hasDwarfWriteType: true }],
            memory: { sections: [{ addr: 0x20000000, size: 0x1000, flags: 3 }] }
        });
        variable._writes.prepareConnection = async () => ({
            kind: "dap",
            sessionId: "debug",
            workspace: "workspace",
            stopEpoch: 1
        });
        variable._writeAuthorization = new (require("../src/writeAuthorization").WriteAuthorization)({
            get: () => undefined,
            update: async () => {}
        });
        variable._writes.execute = async () => {
            attemptedWrites++;
        };
        const values = [{ name: "x", value: 1 }];
        const request = await variable._writes.writeAgentVariables({ values });
        assert(request.confirmationRequired);
        identity = "after";
        await assert.rejects(variable._writes.writeAgentVariables({ values, confirmationId: request.confirmationId }), {
            code: "ELF_CHANGED_DURING_WRITE_CONFIRMATION"
        });
        assert.strictEqual(attemptedWrites, 0);
    });

    await scenario("Reject const scalar and const composite member write plans", async () => {
        const c = require("../src/dwarf/constants");
        const { buildCompositeLayouts } = require("../src/dwarf/types");
        const dies = new Map([
            [1, { tag: c.DW_TAG_base_type, name: "int", encoding: c.DW_ATE_signed, byteSize: 4 }],
            [2, { tag: c.DW_TAG_reference_type, typeRef: 1 }],
            [3, { tag: c.DW_TAG_rvalue_reference_type, typeRef: 1 }],
            [4, { tag: c.DW_TAG_ptr_to_member_type, typeRef: 1 }],
            [5, { tag: c.DW_TAG_base_type, name: "char16_t", encoding: c.DW_ATE_UTF, byteSize: 2 }],
            [6, { tag: c.DW_TAG_const_type, typeRef: 1 }],
            [10, { tag: c.DW_TAG_structure_type, name: "Data", byteSize: 6 }],
            [11, { tag: c.DW_TAG_member, name: "ch", typeRef: 5, memberOffset: 0 }],
            [12, { tag: c.DW_TAG_member, name: "ro", typeRef: 6, memberOffset: 2 }]
        ]);
        const parsed = {
            dies,
            childrenMap: new Map([[10, [11, 12]]]),
            variables: [
                { name: "lref", typeRef: 2 },
                { name: "rref", typeRef: 3 },
                { name: "pmem", typeRef: 4 },
                { name: "cval", typeRef: 6 },
                { name: "data", typeRef: 10 }
            ]
        };
        const dataLayout = buildCompositeLayouts(parsed).get("data");
        // writePlan blocks writes to const variables and const composite members
        const Provider = loadProvider();
        const provider = Object.create(Provider.prototype);
        provider.readElfSymbols = () => ({
            elf: { path: "dummy" },
            symbols: [
                {
                    name: "constScalar",
                    address: 0x20000000,
                    size: 4,
                    watchType: "u32",
                    hasDwarfWriteType: true,
                    isConst: true
                },
                {
                    name: "data",
                    address: 0x20000010,
                    size: 6,
                    isComposite: true,
                    compositeLayout: dataLayout
                }
            ]
        });

        assert.throws(
            () => writePlan([{ name: "constScalar", value: 1 }], () => provider.readElfSymbols()),
            (err) => err.code === "WRITE_NOT_ALLOWED" && /const \/ read-only/.test(err.message),
            "const scalar must reject write plan"
        );

        assert.throws(
            () => writePlan([{ name: "data.ro", value: 1 }], () => provider.readElfSymbols()),
            (err) => err.code === "WRITE_NOT_ALLOWED" && /const \/ read-only/.test(err.message),
            "const composite member must reject write plan"
        );
    });

    await scenario("Enforce real ARM C++ static, reference, const and bitfield write identities", async () => {
        const fs = require("fs");
        const os = require("os");
        const path = require("path");
        const zlib = require("zlib");
        const dwarf = require("../src/dwarf");
        const elf = require("../src/elfSymbols");
        const fixtures = require("./fixtures/cpp-review/elf.json");
        const temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "emberprobe-cpp-writes-"));
        try {
            // Use real GCC DWARF output without requiring a compiler or connected board in CI.
            for (const version of [4, 5]) {
                const buffer = zlib.inflateSync(Buffer.from(fixtures[`dwarf${version}`], "base64"));
                const parsed = dwarf.parseDwarf(buffer);
                const result = elf.parseElfSymbols(buffer);
                new ElfService({ elfSymbols: elf, t: (key) => key })._enrich(
                    result,
                    parsed.types,
                    parsed.layouts,
                    parsed.displayNames
                );
                const byName = new Map(result.symbols.map((symbol) => [symbol.name, symbol]));
                const file = path.join(temporary, `dwarf${version}.elf`);
                fs.writeFileSync(file, buffer);
                result.elf = { path: file };
                result.memory = elf.parseElfSections(buffer);
                const Provider = loadProvider();
                const provider = Object.create(Provider.prototype);
                provider.readElfSymbols = () => result;
                const write = (name) => writePlan([{ name, value: 1 }], () => provider.readElfSymbols());
                assert.throws(() => write("plain.shared"), { code: "INVALID_VARIABLE_PATH" });
                assert.strictEqual(write("Plain::shared").items[0].address, byName.get("_ZN5Plain6sharedE").address);
                assert.strictEqual(
                    write("Holder<int>::object.x").items[0].address,
                    byName.get("_ZN6HolderIiE6objectE").address
                );
                assert.strictEqual(write("virtualObject.own").items.length, 1);
                for (const name of ["reference", "rvalueReference", "memberPointer", "methodPointer"]) {
                    assert.throws(() => write(name), { code: "WRITE_NOT_ALLOWED" });
                }
                assert.throws(() => write("refbox.ref"), { code: "WRITE_NOT_ALLOWED" });
                assert.strictEqual(write("refbox.own").items.length, 1);
                for (const name of ["readonlyRoot.nested.value", "readonlyRoot.values[0]", "readonlyRoot.values[1]"])
                    assert.throws(() => write(name), { code: "WRITE_NOT_ALLOWED" });
                assert.throws(() => write("packed.b"), { code: "UNSUPPORTED_VARIABLE" });
            }
        } finally {
            fs.rmSync(temporary, { recursive: true, force: true });
        }
    });

    console.log("ELF write readiness, cached sections, identity and symbol index tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
