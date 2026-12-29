"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const yazl = require("yazl");
const { build, notices, WASM_FILE, WASM_TARGET } = require("../scripts/build-elf-wasm");
const { verify, verifyVsix } = require("../scripts/verify-elf-wasm");
const {
    OP,
    invoke,
    trackSession,
    packElfAndCompanions,
    packSymbolsBinary,
    memoryByteLength,
    resolveWasmPath
} = require("../src/elfWasm");
const { readSectionEntries } = require("../src/elfFormat");
const { parseDwarf } = require("../src/dwarf");
const { parseDwarfInternal } = require("../src/dwarf/parser");
const { debugSectionData } = require("../src/dwarf/binary");
const { createRuntimeLayoutResolver } = require("../src/dwarf/runtimeTypes");
const { buildDebugSections, buildDwarfElf, buildElf32 } = require("./helpers/elf-fixture");
const { scenario } = require("./helpers/scenario");

// Minimal module with a single bounded memory (memory 1 8192).
const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const EMPTY_WASM = Buffer.from([...WASM_HEADER, 5, 5, 1, 1, 1, 0x80, 0x40]);
// Minimal valid WebAssembly module importing (import "env" "f" (func)): must be rejected by verify().
const IMPORTING_WASM = Buffer.from([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00, // magic + version
    0x01,
    0x04,
    0x01,
    0x60,
    0x00,
    0x00, // type section: () -> ()
    0x02,
    0x09,
    0x01,
    0x03,
    0x65,
    0x6e,
    0x76,
    0x01,
    0x66,
    0x00,
    0x00 // import "env" "f" func 0
]);

async function writeVsix(vsixFile, stagedRoot, mutate = null) {
    const zip = new yazl.ZipFile();
    for (const name of [WASM_FILE, "manifest.json", "THIRD_PARTY_NOTICES.txt"]) {
        const buf = mutate
            ? mutate(name, fs.readFileSync(path.join(stagedRoot, name)))
            : fs.readFileSync(path.join(stagedRoot, name));
        if (buf !== null) zip.addBuffer(buf, `extension/resources/elf-wasm/${name}`);
    }
    zip.end();
    await pipeline(zip.outputStream, fs.createWriteStream(vsixFile));
}

async function run() {
    await scenario("verify accepts staged ELF WASM artifact and rejects tampered inputs", async () => {
        const realPath = resolveWasmPath();
        assert.ok(fs.existsSync(realPath));
        const realManifest = verify(undefined, { checkSources: true });
        assert.strictEqual(realManifest.protocol, 1);
        assert.strictEqual(realManifest.target, WASM_TARGET);
        assert.strictEqual(realManifest.file, WASM_FILE);
        assert.match(realManifest.sha256, /^[0-9a-f]{64}$/);
        assert.match(realManifest.sourceSha256, /^[0-9a-f]{64}$/);

        const temp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-elf-wasm-verify-"));
        try {
            const writeFixture = (bytes, overrides = {}, noticeText = "Notices\n") => {
                fs.writeFileSync(path.join(temp, WASM_FILE), bytes);
                const manifest = {
                    protocol: 1,
                    target: WASM_TARGET,
                    file: WASM_FILE,
                    size: bytes.length,
                    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
                    ...overrides
                };
                fs.writeFileSync(path.join(temp, "manifest.json"), JSON.stringify(manifest, null, 2));
                fs.writeFileSync(path.join(temp, "THIRD_PARTY_NOTICES.txt"), noticeText);
            };

            writeFixture(EMPTY_WASM);
            assert.strictEqual(verify(temp).file, WASM_FILE);

            writeFixture(EMPTY_WASM, { sha256: "0".repeat(64) });
            assert.throws(() => verify(temp), /Invalid ELF WASM identity/);

            writeFixture(EMPTY_WASM, { size: EMPTY_WASM.length + 1 });
            assert.throws(() => verify(temp), /Invalid ELF WASM identity/);

            writeFixture(EMPTY_WASM, { target: "x86_64-unknown-linux-gnu" });
            assert.throws(() => verify(temp), /Invalid ELF WASM identity/);

            writeFixture(EMPTY_WASM, { sourceSha256: "0".repeat(64) });
            assert.throws(() => verify(temp, { checkSources: true }), /Stale ELF WASM artifact/);

            writeFixture(Buffer.from("not-wasm-bytes!!"));
            assert.throws(() => verify(temp), /magic header/);

            for (const memory of [[], [5, 3, 1, 0, 1], [5, 5, 1, 1, 1, 0x81, 0x40]]) {
                writeFixture(Buffer.from([...WASM_HEADER, ...memory]));
                assert.throws(() => verify(temp), /memory limit/);
            }
            writeFixture(IMPORTING_WASM);
            assert.throws(() => verify(temp), /zero external host imports/);

            writeFixture(EMPTY_WASM, {}, "");
            assert.throws(() => verify(temp), /notices missing/);

            // VSIX verification: valid, tampered digest, and missing file.
            writeFixture(EMPTY_WASM);
            const vsix = path.join(temp, "test.vsix");
            await writeVsix(vsix, temp);
            await verifyVsix(vsix, temp);

            await writeVsix(vsix, temp, (name, buf) => (name === WASM_FILE ? Buffer.from([0, 1, 2, 3]) : buf));
            await assert.rejects(() => verifyVsix(vsix, temp), /hash mismatch/);

            await writeVsix(vsix, temp, (name, buf) => (name === "THIRD_PARTY_NOTICES.txt" ? null : buf));
            await assert.rejects(() => verifyVsix(vsix, temp), /files missing/);
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    await scenario("build script stages WASM, manifest, and dependency notices with path/size guards", () => {
        const temp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-elf-wasm-build-"));
        try {
            const depDir = path.join(temp, "dep-crate");
            fs.mkdirSync(depDir, { recursive: true });
            fs.writeFileSync(path.join(depDir, "LICENSE-MIT"), "MIT License text");
            const firstPartyDir = path.join(temp, "first-party");
            fs.mkdirSync(firstPartyDir, { recursive: true });

            const text = notices({
                packages: [
                    {
                        name: "emberprobe-elf-wasm",
                        version: "0.1.0",
                        manifest_path: path.join(firstPartyDir, "Cargo.toml")
                    },
                    {
                        name: "emberprobe-elf-core",
                        version: "0.1.0",
                        manifest_path: path.join(firstPartyDir, "Cargo.toml")
                    },
                    {
                        name: "sample-crate",
                        version: "1.2.3",
                        license: "MIT",
                        repository: "https://example.invalid/sample",
                        manifest_path: path.join(depDir, "Cargo.toml")
                    }
                ]
            });
            assert.ok(!text.includes("emberprobe-elf-wasm"));
            assert.ok(!text.includes("emberprobe-elf-core"));
            assert.ok(text.includes("sample-crate 1.2.3"));
            assert.ok(text.includes("MIT License text"));

            assert.throws(
                () =>
                    notices({
                        packages: [
                            {
                                name: "escape-crate",
                                version: "0.1.0",
                                license_file: "../secret.txt",
                                manifest_path: path.join(depDir, "Cargo.toml")
                            }
                        ]
                    }),
                /escapes package/
            );

            fs.writeFileSync(path.join(depDir, "NOTICE"), Buffer.alloc(1024 * 1024 + 1, 0x41));
            assert.throws(
                () =>
                    notices({
                        packages: [
                            {
                                name: "huge-crate",
                                version: "0.1.0",
                                manifest_path: path.join(depDir, "Cargo.toml")
                            }
                        ]
                    }),
                /byte budget/
            );
            fs.rmSync(path.join(depDir, "NOTICE"));

            // Fake cargo build + metadata run.
            const targetOut = path.join(temp, "native", "elf-wasm", "target", WASM_TARGET, "release");
            fs.mkdirSync(targetOut, { recursive: true });
            fs.writeFileSync(path.join(targetOut, WASM_FILE), EMPTY_WASM);
            const calls = [];
            const staged = build({
                root: temp,
                cargo: "fake-cargo",
                run(cmd, args, options) {
                    if (args[0] === "build") {
                        const flags = options.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f");
                        assert.ok(flags.includes("-Clink-arg=--max-memory=536870912"));
                        assert.ok(flags.includes("--remap-path-prefix=" + temp + "=/emberprobe"));
                    }
                    calls.push([cmd, args[0]]);
                    if (args[0] === "build") return { status: 0 };
                    if (args[0] === "metadata") {
                        return {
                            status: 0,
                            stdout: JSON.stringify({
                                packages: [
                                    {
                                        name: "sample-crate",
                                        version: "1.2.3",
                                        license: "MIT",
                                        manifest_path: path.join(depDir, "Cargo.toml")
                                    }
                                ]
                            })
                        };
                    }
                    return { status: 1 };
                }
            });
            assert.deepStrictEqual(calls, [
                ["fake-cargo", "build"],
                ["fake-cargo", "metadata"]
            ]);
            assert.strictEqual(verify(staged).size, EMPTY_WASM.length);

            assert.throws(
                () =>
                    build({
                        root: temp,
                        cargo: "fake-cargo",
                        run: () => ({ status: 1 })
                    }),
                /ELF WASM build failed/
            );
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    });

    await scenario("Discard the interrupted synchronous parser and retry with a new WASM instance", () => {
        const { loadModule } = require("./helpers/load-module");
        let calls = 0;
        const bridge = loadModule("src/elfWasm.js", {
            vm: {
                runInNewContext(script, context, options) {
                    assert.strictEqual(options.timeout, 10000);
                    if (!calls++) throw Object.assign(new Error("timeout"), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });
                    return context.call();
                }
            }
        });
        const data = buildElf32({
            sections: [{ name: ".data", flags: 3, size: 4 }],
            symbols: [{ name: "counter", value: 0x20000000, size: 4 }]
        });
        const oldSession = bridge.invoke(OP.SESSION_OPEN, {}, packElfAndCompanions(data)).sessionId;
        const stale = bridge.trackSession(oldSession);
        assert.throws(() => bridge.invoke(OP.ELF_SYMBOLS, null, data), { code: "ELF_SYMBOL_BUDGET_EXCEEDED" });
        assert.throws(() => bridge.invoke(OP.SESSION_BIND_SUMMARIZE, { sessionId: oldSession }), {
            code: "INVALID_SESSION"
        });
        const replacement = bridge.trackSession(
            bridge.invoke(OP.SESSION_OPEN, {}, packElfAndCompanions(data)).sessionId
        );
        assert.strictEqual(replacement.sessionId, oldSession);
        assert.throws(() => stale.sessionId, { code: "INVALID_SESSION" });
        stale.close();
        assert.doesNotThrow(() => bridge.invoke(OP.SESSION_BIND_SUMMARIZE, { sessionId: replacement.sessionId }));
        replacement.close();
        assert.strictEqual(
            bridge.decodeElfSymbolsBinary(bridge.invoke(OP.ELF_SYMBOLS, null, data)).symbols[0].name,
            "counter"
        );
    });

    await scenario("WASM bridge handles C++/Rust demangling, session lifecycle, and packing", () => {
        assert.strictEqual(invoke(OP.DEMANGLE_VTABLE, { name: "_ZTVN3app6WidgetE" }), "app::Widget");
        assert.strictEqual(invoke(OP.DEMANGLE_VTABLE, { name: "_ZTVN3app6HolderIiEE" }), "app::Holder<int>");
        assert.strictEqual(invoke(OP.DEMANGLE_VTABLE, { name: "_Z3foov" }), null);
        assert.strictEqual(invoke(OP.DEMANGLE_VTABLE, { name: "_ZTV" }), null);

        assert.strictEqual(invoke(OP.DEMANGLE_SYMBOL, { name: "_ZN3app6Sensor4readEv" }), "app::Sensor::read()");
        const rustLegacy = invoke(OP.DEMANGLE_SYMBOL, { name: "_ZN4core3fmt5write17h1234567890abcdefE" });
        assert.strictEqual(rustLegacy, "core::fmt::write");
        const rustV0 = invoke(OP.DEMANGLE_SYMBOL, { name: "_RNvCs1234_7mycrate3foo" });
        assert.strictEqual(rustV0, "mycrate::foo");
        assert.strictEqual(invoke(OP.DEMANGLE_SYMBOL, { name: "plain_c_symbol" }), null);

        assert.throws(() => invoke(OP.ELF_HEADER, null, Buffer.from("short")), /Truncated|ELF/i);
        assert.throws(
            () => invoke(OP.SESSION_BIND_SUMMARIZE, { sessionId: 999999 }),
            (err) => err.code === "INVALID_SESSION"
        );

        const packed = packElfAndCompanions(Buffer.from("ELF!"), [
            { parentUnitId: 2, path: "unit.dwo", buffer: Buffer.from("DWO!") }
        ]);
        assert.strictEqual(packed.readUInt32LE(0), 4);
        assert.strictEqual(packed.readUInt32LE(8), 1);
        assert.strictEqual(packed.readUInt32LE(12), 2);

        const handle = trackSession(123456);
        handle.close();
        handle.close();
        assert.ok(memoryByteLength() > 0);
    });

    await scenario("WASM parser guards wasm32 truncation, Pass 1 diagnostics, UTF-8/NUL symbols, and isolation", () => {
        const zlib = require("node:zlib");

        // 1. Oversized i64 budget override must not truncate to 1 on wasm32.
        const simpleAbbrev = Buffer.from([1, 0x11, 1, 0, 0, 2, 0x24, 0, 0x03, 0x08, 0, 0, 0]);
        const simpleBody = Buffer.concat([Buffer.from([1, 2]), Buffer.from("int\0"), Buffer.from([0])]);
        const simpleUnit = Buffer.alloc(11 + simpleBody.length);
        simpleUnit.writeUInt32LE(simpleUnit.length - 4, 0);
        simpleUnit.writeUInt16LE(4, 4);
        simpleUnit.writeUInt32LE(0, 6);
        simpleUnit[10] = 4;
        simpleBody.copy(simpleUnit, 11);
        const simpleElf = buildDwarfElf(simpleUnit, simpleAbbrev);
        const budgetResp = invoke(
            OP.SESSION_OPEN,
            {
                hasFilePath: false,
                budgets: { dies: 0x100000001 },
                companionsResolved: true,
                includeGraph: false
            },
            packElfAndCompanions(simpleElf)
        );
        assert.strictEqual(budgetResp.partial, null);
        assert.deepStrictEqual(budgetResp.diagnostics, []);
        if (budgetResp.sessionId) invoke(OP.SESSION_CLOSE, { sessionId: budgetResp.sessionId });

        // 2. DWARF64 unit_length >= 2^32 must not wrap on wasm32 or smuggle trailing bytes as a new CU.
        const d64ZeroWrap = Buffer.alloc(32, 0);
        d64ZeroWrap.writeUInt32LE(0xffffffff, 0);
        d64ZeroWrap.writeBigUInt64LE(0x100000000n, 4);
        const pWrap = parseDwarfInternal(buildDwarfElf(d64ZeroWrap, Buffer.from([0])));
        assert.strictEqual(pWrap.diagnostics[0].code, "DWARF_CU_INVALID");
        assert.match(pWrap.diagnostics[0].message, /Truncated DWARF unit/);

        const varAbbrev = Buffer.from([1, 0x11, 1, 0, 0, 2, 0x34, 0, 0x03, 0x08, 0x02, 0x18, 0, 0, 0]);
        const varBody = Buffer.concat([
            Buffer.from([1, 2]),
            Buffer.from("phantom\0"),
            Buffer.from([5, 0x03, 0x00, 0x00, 0x00, 0x20]),
            Buffer.from([0])
        ]);
        const cu2 = Buffer.alloc(11 + varBody.length);
        cu2.writeUInt32LE(cu2.length - 4, 0);
        cu2.writeUInt16LE(4, 4);
        cu2.writeUInt32LE(0, 6);
        cu2[10] = 4;
        varBody.copy(cu2, 11);
        const smuggleHdr = Buffer.alloc(16, 0);
        smuggleHdr.writeUInt32LE(0xffffffff, 0);
        smuggleHdr.writeBigUInt64LE(0x100000004n, 4);
        const pSmuggle = parseDwarfInternal(buildDwarfElf(Buffer.concat([smuggleHdr, cu2]), varAbbrev));
        assert.deepStrictEqual(pSmuggle.variables, []);
        assert.strictEqual(pSmuggle.diagnostics[0].code, "DWARF_CU_INVALID");

        // 3. Pass 0 -> Pass 1 retry (needs_locals) preserves primary section-stage diagnostics.
        const pass1Abbrev = Buffer.from([
            1, 0x11, 1, 0, 0, 2, 0x2e, 1, 0x03, 0x08, 0, 0, 3, 0x34, 0, 0x03, 0x08, 0, 0, 4, 0x34, 0, 0x31, 0x13, 0x02,
            0x18, 0, 0, 0
        ]);
        const refBuf = Buffer.alloc(4);
        refBuf.writeUInt32LE(15, 0);
        const pass1Body = Buffer.concat([
            Buffer.from([1, 2]),
            Buffer.from("f\0"),
            Buffer.from([3]),
            Buffer.from("x\0"),
            Buffer.from([0]),
            Buffer.from([4]),
            refBuf,
            Buffer.from([5, 0x03, 0x00, 0x00, 0x00, 0x20]),
            Buffer.from([0])
        ]);
        const pass1Unit = Buffer.alloc(11 + pass1Body.length);
        pass1Unit.writeUInt32LE(pass1Unit.length - 4, 0);
        pass1Unit.writeUInt16LE(4, 4);
        pass1Unit.writeUInt32LE(0, 6);
        pass1Unit[10] = 4;
        pass1Body.copy(pass1Unit, 11);
        const pass1Elf = buildElf32({
            sections: [
                ...buildDebugSections({ info: pass1Unit, abbrev: pass1Abbrev }),
                { name: ".debug_types", flags: 0x800, data: Buffer.from([1, 2, 3]) }
            ],
            layout: { dataAlignment: 1 }
        });
        const pass1Parsed = parseDwarfInternal(pass1Elf);
        assert.deepStrictEqual(
            pass1Parsed.variables.map((v) => v.name),
            ["x"]
        );
        assert.ok(
            pass1Parsed.diagnostics.some((d) => d.code === "DWARF_SECTION_INVALID" && d.section === ".debug_types")
        );

        // 4. Invalid abbreviation table CU is rolled back and not counted in partial.loadedUnits.
        const badAbbrevCu = Buffer.alloc(11);
        badAbbrevCu.writeUInt32LE(7, 0);
        badAbbrevCu.writeUInt16LE(4, 4);
        badAbbrevCu.writeUInt32LE(9999, 6);
        badAbbrevCu[10] = 4;
        const rollbackParsed = parseDwarfInternal(
            buildDwarfElf(Buffer.concat([badAbbrevCu, simpleUnit]), simpleAbbrev),
            {
                budgets: { dies: 1 }
            }
        );
        assert.strictEqual(rollbackParsed.partial.loadedUnits, 0);
        assert.strictEqual(rollbackParsed.partial.droppedUnits, 1);

        // 5. UTF-8 symbol names & embedded NUL bytes in binary symbol tables never panic or desync.
        const utf8Resp = invoke(
            OP.SESSION_OPEN,
            { hasFilePath: false, companionsResolved: true, includeGraph: false },
            packElfAndCompanions(buildDwarfElf(cu2, varAbbrev))
        );
        try {
            invoke(
                OP.SESSION_BIND_SUMMARIZE,
                { sessionId: utf8Resp.sessionId, initResolvers: false },
                packSymbolsBinary([{ name: "中文\0phantom", address: 0x20000000, size: 4, elfName: "_Z7phantomE" }])
            );
        } finally {
            invoke(OP.SESSION_CLOSE, { sessionId: utf8Resp.sessionId });
        }
        assert.strictEqual(invoke(OP.DEMANGLE_VTABLE, { name: "_ZTV6Widget" }), "Widget");

        // 6. Legacy .zdebug_ handling & remaining shared decompression budget enforcement.
        const rawNonZlib = Buffer.from("NOT_ZLIB_0123456");
        const budget = { decoded: 0, max: 1024 };
        assert.strictEqual(
            debugSectionData(
                rawNonZlib,
                { offset: 0, size: rawNonZlib.length, flags: 0 },
                ".zdebug_info",
                budget
            ).toString(),
            "NOT_ZLIB_0123456"
        );
        assert.strictEqual(budget.decoded, 0);
        assert.throws(
            () => debugSectionData(Buffer.from("ZLIB1234"), { offset: 0, size: 8, flags: 0 }, ".zdebug_info"),
            /Truncated legacy compressed DWARF header/
        );
        const payload = zlib.deflateSync(Buffer.alloc(256, 0x41));
        const chdr = Buffer.alloc(12);
        chdr.writeUInt32LE(1, 0);
        chdr.writeUInt32LE(256, 4);
        chdr.writeUInt32LE(1, 8);
        const compressed = Buffer.concat([chdr, payload]);
        assert.throws(
            () =>
                debugSectionData(compressed, { offset: 0, size: compressed.length, flags: 0x800 }, ".debug_info", {
                    decoded: 0,
                    max: 64
                }),
            (err) => err.code === "DWARF_BUDGET_EXCEEDED"
        );

        // 7. readSectionEntries rejects oversized u16 fields with the section table error, not WASM_REQUEST_ERROR.
        assert.throws(
            () => readSectionEntries(Buffer.alloc(128), { shoff: 52, shentsize: 65536, shnum: 1 }),
            (err) => !err.code && /ELF 节头表越界或条目大小无效/.test(err.message)
        );

        // 8. Shared type/layout entries are isolated against cross-variable mutation and live runtime sessions support symbols + close().
        const structAbbrev = Buffer.from([
            1, 0x11, 1, 0, 0, 2, 0x24, 0, 0x03, 0x08, 0x0b, 0x0b, 0x3e, 0x0b, 0, 0, 3, 0x13, 1, 0x03, 0x08, 0x0b, 0x0b,
            0, 0, 4, 0x0d, 0, 0x03, 0x08, 0x49, 0x13, 0x38, 0x0b, 0, 0, 5, 0x34, 0, 0x03, 0x08, 0x49, 0x13, 0x02, 0x18,
            0, 0, 0
        ]);
        const r12 = Buffer.alloc(4);
        r12.writeUInt32LE(12, 0);
        const r19 = Buffer.alloc(4);
        r19.writeUInt32LE(19, 0);
        const structBody = Buffer.concat([
            Buffer.from([1, 2]),
            Buffer.from("u32\0"),
            Buffer.from([4, 7]),
            Buffer.from([3]),
            Buffer.from("S\0"),
            Buffer.from([4]),
            Buffer.from([4]),
            Buffer.from("a\0"),
            r12,
            Buffer.from([0, 0, 5]),
            Buffer.from("v1\0"),
            r19,
            Buffer.from([5, 3, 0, 0, 0, 0x20]),
            Buffer.from([5]),
            Buffer.from("v2\0"),
            r19,
            Buffer.from([5, 3, 4, 0, 0, 0x20]),
            Buffer.from([0])
        ]);
        const structUnit = Buffer.alloc(11 + structBody.length);
        structUnit.writeUInt32LE(structUnit.length - 4, 0);
        structUnit.writeUInt16LE(4, 4);
        structUnit.writeUInt32LE(0, 6);
        structUnit[10] = 4;
        structBody.copy(structUnit, 11);
        const structElf = buildDwarfElf(structUnit, structAbbrev);
        const parsedNoRt = parseDwarf(structElf, { runtime: false });
        assert.notStrictEqual(parsedNoRt.types.get("v1"), parsedNoRt.types.get("v2"));
        assert.notStrictEqual(parsedNoRt.layouts.get("v1"), parsedNoRt.layouts.get("v2"));
        const parsedWithRt = parseDwarf(structElf, { runtime: true });
        assert.ok(parsedWithRt.layouts.get("v1"));
        const rtResolver = createRuntimeLayoutResolver(parseDwarfInternal(structElf), [
            { name: "v1", address: 0x20000000, size: 4 }
        ]);
        assert.strictEqual(rtResolver("v1"), null);
        rtResolver.close();
    });

    await scenario(
        "Enforce soft memory budget rollback, targeted local hydration, functionNames filtering, and structured OOM errors",
        () => {
            const { loadModule } = require("./helpers/load-module");
            const { decodeSessionSummaryBinary } = require("../src/elfWasm");

            // 1. Soft memory_bytes budget rolls back the offending CU atomically to DWARF_PARTIAL(budget: "memory").
            const baseAbbrev = Buffer.from([
                1,
                0x11,
                1,
                0,
                0, // CU
                2,
                0x24,
                0,
                0x03,
                0x08,
                0x0b,
                0x0b,
                0x3e,
                0x0b,
                0,
                0, // base type
                0
            ]);
            const makeBaseCu = (count, prefix) => {
                const chunks = [Buffer.from([1])];
                for (let i = 0; i < count; i++) {
                    chunks.push(
                        Buffer.from([2]),
                        Buffer.from(`${prefix}_type_${i}_padding_name\0`),
                        Buffer.from([4, 5])
                    );
                }
                chunks.push(Buffer.from([0]));
                const body = Buffer.concat(chunks);
                const cu = Buffer.alloc(11 + body.length);
                cu.writeUInt32LE(7 + body.length, 0);
                cu.writeUInt16LE(4, 4);
                cu.writeUInt32LE(0, 6);
                cu[10] = 4;
                body.copy(cu, 11);
                return cu;
            };
            const memElf = buildDwarfElf(Buffer.concat([makeBaseCu(16, "cu0"), makeBaseCu(450, "cu1")]), baseAbbrev);
            const memParsed = parseDwarfInternal(memElf, { budgets: { memoryBytes: 16 * 1024 } });
            assert.strictEqual(memParsed.partial?.budget, "memory");
            assert.strictEqual(memParsed.partial?.loadedUnits, 1);
            assert.strictEqual(memParsed.partial?.droppedUnits, 1);
            assert.ok(memParsed.diagnostics.some((d) => d.code === "DWARF_PARTIAL"));

            // 2. Targeted CU hydration keeps referenced locals without retaining unreferenced locals or subprogram template params.
            const hydAbbrev = Buffer.from([
                1,
                0x11,
                1,
                0,
                0, // CU
                2,
                0x2e,
                1,
                0x03,
                0x08,
                0x6e,
                0x08,
                0,
                0, // subprogram (name, linkage_name)
                3,
                0x34,
                0,
                0x03,
                0x08,
                0,
                0, // local var (no static location)
                4,
                0x2f,
                0,
                0x03,
                0x08,
                0,
                0, // template_type_parameter under subprogram
                5,
                0x34,
                0,
                0x31,
                0x13,
                0x02,
                0x18,
                0,
                0, // static var with DW_AT_abstract_origin (ref4)
                0
            ]);
            const hydChunks = [Buffer.from([1])];
            hydChunks.push(Buffer.from([2]), Buffer.from("fn0\0"), Buffer.from("_Z3fn0v\0"));
            const refOriginOffset = 11 + Buffer.concat(hydChunks).length;
            hydChunks.push(Buffer.from([3]), Buffer.from("needed_local\0"));
            for (let i = 0; i < 15; i++) {
                hydChunks.push(Buffer.from([3]), Buffer.from(`unused_local_${i}\0`));
                hydChunks.push(Buffer.from([4]), Buffer.from(`T${i}\0`));
            }
            hydChunks.push(Buffer.from([0])); // end fn0
            hydChunks.push(Buffer.from([2]), Buffer.from("fn1\0"), Buffer.from("_Z3fn1v\0"));
            for (let i = 0; i < 15; i++) {
                hydChunks.push(Buffer.from([3]), Buffer.from(`other_local_${i}\0`));
            }
            hydChunks.push(Buffer.from([0])); // end fn1
            const ref4 = Buffer.alloc(4);
            ref4.writeUInt32LE(refOriginOffset, 0);
            hydChunks.push(Buffer.from([5]), ref4, Buffer.from([5, 0x03, 0x00, 0x00, 0x00, 0x20]));
            hydChunks.push(Buffer.from([0])); // end CU
            const hydBody = Buffer.concat(hydChunks);
            const hydCu = Buffer.alloc(11 + hydBody.length);
            hydCu.writeUInt32LE(7 + hydBody.length, 0);
            hydCu.writeUInt16LE(4, 4);
            hydCu.writeUInt32LE(0, 6);
            hydCu[10] = 4;
            hydBody.copy(hydCu, 11);
            const hydElf = buildDwarfElf(hydCu, hydAbbrev);
            const hydParsed = parseDwarfInternal(hydElf);
            assert.deepStrictEqual(
                hydParsed.variables.map((v) => v.name),
                ["needed_local"]
            );
            const dieNames = [...hydParsed.dies.values()].map((d) => d.name).filter(Boolean);
            assert.ok(dieNames.includes("needed_local"));
            assert.ok(!dieNames.includes("unused_local_0"), "unreferenced locals must stay pruned");
            assert.ok(!dieNames.includes("other_local_0"), "locals in other subprograms must stay pruned");
            assert.ok(!dieNames.includes("T0"), "template type params inside subprograms must stay pruned");

            // 3. OP.SESSION_BIND_SUMMARIZE filters subprogram displayNames when functionNames is supplied.
            const openResp = invoke(OP.SESSION_OPEN, { rawElf: true, includeVariables: false }, hydElf);
            try {
                assert.deepStrictEqual(openResp.subprograms, [], "LiteResp never dumps subprograms");
                const filtered = decodeSessionSummaryBinary(
                    invoke(OP.SESSION_BIND_SUMMARIZE, {
                        sessionId: openResp.sessionId,
                        initResolvers: false,
                        functionNames: ["_Z3fn0v"]
                    })
                );
                const dispMap = new Map(filtered.displayNames);
                assert.strictEqual(dispMap.get("_Z3fn0v"), "fn0");
                assert.strictEqual(dispMap.has("_Z3fn1v"), false);
            } finally {
                invoke(OP.SESSION_CLOSE, { sessionId: openResp.sessionId });
            }

            // 4. Structured DWARF_BUDGET_EXCEEDED on ep_alloc OOM and high-memory WebAssembly.RuntimeError trap,
            // while non-OOM low-memory traps (e.g. memory access out of bounds) keep their RuntimeError identity.
            const origInstance = WebAssembly.Instance;
            try {
                let trapMode = "alloc";
                let memBytes = 400 * 1024 * 1024;
                WebAssembly.Instance = function MockInstance(mod, imports) {
                    const real = new origInstance(mod, imports);
                    return {
                        exports: {
                            ...real.exports,
                            memory: {
                                get buffer() {
                                    return { byteLength: memBytes };
                                }
                            },
                            ep_alloc: (len) => (trapMode === "alloc" ? 0 : real.exports.ep_alloc(len)),
                            ep_invoke: () => {
                                if (trapMode === "oob") {
                                    throw new WebAssembly.RuntimeError("memory access out of bounds");
                                }
                                if (trapMode === "oom_msg") {
                                    throw new WebAssembly.RuntimeError("out of memory");
                                }
                                if (trapMode === "hex_timeout") {
                                    throw Object.assign(new Error("Script execution timed out."), {
                                        code: "ERR_SCRIPT_EXECUTION_TIMEOUT"
                                    });
                                }
                                throw new WebAssembly.RuntimeError("unreachable");
                            }
                        }
                    };
                };
                const oomBridge = loadModule("src/elfWasm.js");
                assert.throws(() => oomBridge.invoke(OP.ELF_HEADER, null, Buffer.alloc(52)), {
                    code: "DWARF_BUDGET_EXCEEDED",
                    wasmOom: true
                });
                trapMode = "trap";
                assert.throws(() => oomBridge.invoke(OP.ELF_HEADER, null, Buffer.alloc(0)), {
                    code: "DWARF_BUDGET_EXCEEDED",
                    wasmOom: true,
                    wasmTrapped: true
                });
                memBytes = 2 * 1024 * 1024;
                trapMode = "oob";
                assert.throws(
                    () => oomBridge.invoke(OP.ELF_HEADER, null, Buffer.alloc(0)),
                    (err) =>
                        err instanceof WebAssembly.RuntimeError &&
                        err.message === "memory access out of bounds" &&
                        err.wasmTrapped === true &&
                        !err.wasmOom &&
                        err.code !== "DWARF_BUDGET_EXCEEDED"
                );
                trapMode = "oom_msg";
                assert.throws(() => oomBridge.invoke(OP.ELF_HEADER, null, Buffer.alloc(0)), {
                    code: "DWARF_BUDGET_EXCEEDED",
                    wasmOom: true,
                    wasmTrapped: true
                });
                trapMode = "hex_timeout";
                assert.throws(() => oomBridge.invoke(OP.HEX_RANGES, null, Buffer.alloc(0)), {
                    code: "HEX_BUDGET_EXCEEDED",
                    wasmTrapped: true
                });
            } finally {
                WebAssembly.Instance = origInstance;
            }
        }
    );

    await scenario("Release idle memory after failed opens without closing unrelated sessions", () => {
        const { loadModule } = require("./helpers/load-module");
        const bridge = loadModule("src/elfWasm.js");
        const elf = buildDwarfElf(Buffer.alloc(1024), Buffer.alloc(12), { compress: true });
        const padded = Buffer.alloc(34 * 1024 * 1024);
        elf.copy(padded);
        const failOpen = () => bridge.invoke(OP.SESSION_OPEN, { rawElf: true, budgets: { sectionBytes: 512 } }, padded);
        assert.throws(failOpen, { code: "DWARF_BUDGET_EXCEEDED" });
        assert.strictEqual(bridge.currentMemoryByteLength(), 0);
        const { sessionId } = bridge.invoke(OP.SESSION_OPEN, { rawElf: true }, elf);
        try {
            assert.throws(failOpen, { code: "DWARF_BUDGET_EXCEEDED" });
            bridge.invoke(OP.SESSION_CLOSE, { sessionId: sessionId + 1 });
            assert.ok(bridge.currentMemoryByteLength() > 32 * 1024 * 1024);
            bridge.invoke(OP.SESSION_BIND_SUMMARIZE, { sessionId });
        } finally {
            bridge.invoke(OP.SESSION_CLOSE, { sessionId });
        }
        assert.strictEqual(bridge.currentMemoryByteLength(), 0);
    });

    await scenario("Share same-root runtime layouts while isolating different roots and mutable members", () => {
        const { fixture, base, pointer, member, composite, variable } = require("./helpers/dwarf-tree");
        const { decodeAllLayoutsBinary } = require("../src/elfWasm");
        const { buffer } = fixture([
            [
                base("int"),
                pointer("ptr", "int"),
                composite("foo", "Foo", 4, [member("field", "p", "ptr", 0)]),
                composite("bar", "Bar", 4, [member("other", "q", "ptr", 0)]),
                ...Array.from({ length: 800 }, (_, i) => variable("foo" + i, "foo", 0x20000000 + i * 4)),
                variable("bar", "bar", 0x20010000),
                variable("p1", "ptr", 0x20010004),
                variable("p2", "ptr", 0x20010008)
            ]
        ]);
        const { sessionId } = invoke(OP.SESSION_OPEN, { rawElf: true, includeVariables: false }, buffer);
        try {
            const wire = invoke(OP.SESSION_ALL_LAYOUTS, { sessionId, includeRuntime: true });
            const meta = JSON.parse(wire.toString("utf8", 8, 8 + wire.readUInt32LE(0)));
            assert.strictEqual(meta.layouts.length, 3);
            const { layouts } = decodeAllLayoutsBinary(wire);
            assert.strictEqual(layouts.size, 803);
            const first = layouts.get("foo0"),
                last = layouts.get("foo799");
            assert.strictEqual(first.runtimeLayout, last.runtimeLayout);
            assert.ok(Object.isFrozen(first.runtimeLayout.types[0]));
            assert.notStrictEqual(first.runtimeLayout, layouts.get("bar").runtimeLayout);
            assert.strictEqual(layouts.get("p1").runtimeLayout, layouts.get("p2").runtimeLayout);
            first.members[0].name = "changed";
            assert.strictEqual(last.members[0].name, "p");
        } finally {
            invoke(OP.SESSION_CLOSE, { sessionId });
        }
    });

    console.log("ELF WASM build, verification and bridge tests passed");
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
