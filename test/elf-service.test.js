"use strict";
const fs = require("fs");

const assert = require("assert");
const { ElfService } = require("../src/services/elfService");
const { createFixture } = require("./helpers/service-fixture");
const { scenario } = require("./helpers/scenario");
(async () => {
    const fixture = createFixture();
    const { elf } = fixture;
    try {
        let dwarfParses = 0;
        const elfService = new ElfService({
            context: { workspaceState: { get: () => elf } },
            cacheKey: "elf",
            fs,
            crypto: require("crypto"),
            cleanPath: (value) => value,
            t: (key) => key,
            elfSymbols: {
                parseElfSections: () => ({ sections: [], programHeaders: [] }),
                parseElfSymbols: () => ({ symbols: [{ name: "counter", size: 4 }], warnings: [] }),
                defaultType: () => "u32"
            },
            dwarf: {
                parseDwarf: () => {
                    dwarfParses++;
                    return {
                        types: new Map([["counter", { typeName: "unsigned int", watchType: "u32" }]]),
                        layouts: new Map()
                    };
                }
            }
        });
        const firstElf = elfService.read();
        assert.strictEqual(firstElf.symbols[0].hasDwarfWriteType, true);
        assert.strictEqual(elfService.read(), firstElf, "matching content hash should reuse the enriched result");
        assert.strictEqual(dwarfParses, 1);
        elfService.invalidate();
        elfService.read();
        assert.strictEqual(dwarfParses, 2);

        const noDwarfWide = new ElfService({
            context: { workspaceState: { get: () => elf } },
            cacheKey: "elf",
            fs,
            crypto: require("crypto"),
            cleanPath: (value) => value,
            t: (key) => key,
            elfSymbols: {
                parseElfSections: () => ({ sections: [], programHeaders: [] }),
                parseElfSymbols: () => ({ symbols: [{ name: "wide", size: 8 }], warnings: [] }),
                defaultType: (size) => (size === 8 ? "u64" : "u32")
            },
            dwarf: { parseDwarf: () => ({ types: new Map(), layouts: new Map() }) }
        }).read().symbols[0];
        assert.strictEqual(noDwarfWide.isComposite, false, "an 8-byte symbol without DWARF should remain a scalar");
        assert.strictEqual(noDwarfWide.watchType, "u64");
        assert.strictEqual(noDwarfWide.hasDwarfWriteType, false, "a guessed u64 type must remain read-only");

        const typedefStruct = new ElfService({
            context: { workspaceState: { get: () => elf } },
            cacheKey: "elf",
            fs,
            crypto: require("crypto"),
            cleanPath: (value) => value,
            t: (key) => key,
            elfSymbols: {
                parseElfSections: () => ({ sections: [], programHeaders: [] }),
                parseElfSymbols: () => ({ symbols: [{ name: "sensor", size: 4 }], warnings: [] }),
                defaultType: () => "u32"
            },
            dwarf: {
                parseDwarf: () => ({
                    types: new Map([["sensor", { kind: "struct", typeName: "SensorAlias", watchType: "" }]]),
                    layouts: new Map()
                })
            }
        }).read().symbols[0];
        assert.strictEqual(typedefStruct.isComposite, true, "a typedef struct must stay composite at scalar width");
        assert.strictEqual(typedefStruct.watchType, "");
        assert.strictEqual(typedefStruct.hasDwarfWriteType, false);
        const pointer = { name: "pointer", size: 4 };
        elfService._enrich(
            { symbols: [pointer] },
            new Map([["pointer", { kind: "scalar", typeName: "struct Sensor *", watchType: "u32" }]])
        );
        assert.strictEqual(pointer.isComposite, false, "a pointer to a struct must remain a scalar pointer");

        scenario("Offer pointer graphs for typedefs without allowing pointer storage writes", () => {
            const handle = { name: "handle", size: 4 };
            const value = { name: "value", size: 4 };
            const type = { kind: "scalar", typeName: "Handle", watchType: "u32" };
            elfService._enrich(
                { symbols: [handle, value] },
                new Map([
                    ["handle", { ...type, isPointer: true, pointerTarget: "data" }],
                    ["value", type]
                ])
            );
            assert.strictEqual(handle.hasRuntimeLayout, true);
            assert.strictEqual(handle.hasDwarfWriteType, false);
            assert.strictEqual(handle.isComposite, false);
            assert.strictEqual(value.hasRuntimeLayout, false);
        });

        // ELF size has a hard limit before parsing. autoDetect picks the workspace .elf with the newest mtime, and
        // without a limit a multi-GB .elf would be read whole and fed to the DWARF parser.
        let readCalls = 0;
        const oversized = new ElfService({
            context: { workspaceState: { get: () => "/fake/huge.elf" } },
            cacheKey: "elf",
            fs: {
                statSync: () => ({ size: 128 * 1024 * 1024, mtimeMs: 1 }),
                readFileSync: () => {
                    readCalls++;
                    throw new Error("readFileSync must not be reached for an oversized ELF");
                }
            },
            crypto: require("crypto"),
            cleanPath: (value) => value,
            t: (key) => key,
            elfSymbols: {
                parseElfSections: () => ({ sections: [], programHeaders: [] }),
                parseElfSymbols: () => ({ symbols: [], warnings: [] }),
                defaultType: () => "u32"
            },
            dwarf: { parseDwarf: () => ({ types: new Map(), layouts: new Map() }) }
        });
        assert.throws(() => oversized.read(), { code: "ELF_TOO_LARGE" }, "an ELF over the size limit is rejected");
        assert.strictEqual(readCalls, 0, "the size check runs before readFileSync");
    } finally {
        fixture.dispose();
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
