"use strict";
const assert = require("assert");
const { parseElfSymbols, parseElfSections, nearestFunction } = require("../src/elfSymbols");
const { readElf32Header, EM_ARM, EM_RISCV, EM_XTENSA } = require("../src/elfFormat");
const { buildElf32, buildElf64, buildStringTable } = require("./helpers/elf-fixture");
const { scenario } = require("./helpers/scenario");

assert.throws(
    () => readElf32Header(buildElf64()),
    /32 位 ELF/,
    "ELF64 fixtures must not relax the Cortex-M format guard"
);

// Builds a minimal ELF32 (little-endian, ARM) with named sections (shstrtab), program headers and function symbols:
// .text @0x08000000 (ALLOC|EXECINSTR), .data @0x20000000 (ALLOC|WRITE, LMA 0x08000100), .bss (NOBITS)
function buildElf() {
    const sectionOrder = [".shstrtab", ".strtab", ".symtab", ".text", ".data", ".bss"];
    const names = buildStringTable(sectionOrder).data;
    const strings = buildStringTable(["myGlobal", "main", "uart_send"]).data;
    const stringOffset = 52 + names.length;
    const symbolOffset = (stringOffset + strings.length + 3) & ~3;
    const programOffset = symbolOffset + 5 * 16;
    return buildElf32({
        sections: [
            { name: ".text", flags: 0x6, addr: 0x08000000, offset: 0, size: 0x100, data: Buffer.alloc(0) },
            { name: ".data", flags: 0x3, addr: 0x20000000, offset: 0x100, size: 0x10, data: Buffer.alloc(0) },
            { name: ".bss", type: 8, flags: 0x3, addr: 0x20000010, size: 0x20 }
        ],
        symbols: [
            { name: "myGlobal", value: 0x20000000, size: 4, info: 0x11, section: 5 },
            { name: "main", value: 0x08000001, size: 0x40, info: 0x12, section: 4 },
            { name: "uart_send", value: 0x08000041, size: 0x20, info: 0x12, section: 4 },
            { name: "main", value: 0x08000061, size: 0x10, info: 0x02, section: 4 }
        ],
        programHeaders: [
            { offset: 0, vaddr: 0x08000000, paddr: 0x08000000, filesz: 0x100, memsz: 0x100, flags: 5 },
            { offset: 0x100, vaddr: 0x20000000, paddr: 0x08000100, filesz: 0x10, memsz: 0x30, flags: 6 }
        ],
        layout: {
            sectionOrder,
            sectionOffsets: { ".shstrtab": 52, ".strtab": stringOffset, ".symtab": symbolOffset },
            programHeaderOffset: programOffset,
            sectionHeaderOffset: programOffset + 64
        }
    });
}

(() => {
    const elf = buildElf();

    // parseElfSections: section names, load addresses, flags and program headers
    const { sections, programHeaders } = parseElfSections(elf);
    const byName = new Map(sections.map((s) => [s.name, s]));
    const text = byName.get(".text");
    assert.ok(text, "should resolve section names via shstrtab");
    assert.strictEqual(text.addr, 0x08000000);
    assert.strictEqual(text.flags, 0x6);
    assert.strictEqual(text.type, 1);
    assert.strictEqual(text.size, 0x100);
    const data = byName.get(".data");
    assert.strictEqual(data.addr, 0x20000000);
    assert.strictEqual(data.flags, 0x3);
    const bss = byName.get(".bss");
    assert.strictEqual(bss.type, 8, ".bss is SHT_NOBITS");
    assert.strictEqual(bss.size, 0x20);

    assert.strictEqual(programHeaders.length, 2);
    assert.strictEqual(programHeaders[1].vaddr, 0x20000000);
    assert.strictEqual(programHeaders[1].paddr, 0x08000100, ".data LMA comes from p_paddr");
    assert.strictEqual(programHeaders[1].filesz, 0x10);
    assert.strictEqual(programHeaders[1].memsz, 0x30);

    // Flash/RAM totals (same rules as extension._analyzeElf)
    const SHF_WRITE = 1,
        SHF_ALLOC = 2,
        SHT_NOBITS = 8;
    const alloc = sections.filter((s) => s.flags & SHF_ALLOC && s.size);
    const flashTotal = alloc.filter((s) => s.type !== SHT_NOBITS).reduce((sum, s) => sum + s.size, 0);
    const ramTotal = alloc.filter((s) => s.flags & SHF_WRITE).reduce((sum, s) => sum + s.size, 0);
    assert.strictEqual(flashTotal, 0x110, "flash = .text + .data load copy");
    assert.strictEqual(ramTotal, 0x30, "ram = .data + .bss");

    // parseElfSymbols: function symbols (Thumb bit cleared, sorted by address)
    const { symbols, functions } = parseElfSymbols(elf);
    assert.deepStrictEqual(
        symbols.map((s) => s.name),
        ["myGlobal"]
    );
    assert.deepStrictEqual(
        functions.map((f) => f.name),
        ["main", "uart_send", "main"],
        "same-name functions at distinct addresses must be preserved"
    );
    assert.strictEqual(functions[0].address, 0x08000000, "Thumb bit must be cleared");
    assert.strictEqual(functions[1].address, 0x08000040);
    assert.strictEqual(functions[2].address, 0x08000060);

    // nearestFunction: inside a function, out of range, below the first function (displayName falls back to the raw
    // name)
    assert.deepStrictEqual(nearestFunction(functions, 0x08000012), {
        name: "main",
        displayName: "main",
        offset: 0x12
    });
    assert.deepStrictEqual(
        nearestFunction(functions, 0x08000051),
        { name: "uart_send", displayName: "uart_send", offset: 0x10 },
        "Thumb bit in query address is cleared"
    );
    assert.deepStrictEqual(
        nearestFunction(functions, 0x08000065),
        { name: "main", displayName: "main", offset: 0x4 },
        "later same-name static function must remain symbolizable"
    );
    assert.strictEqual(nearestFunction(functions, 0x08000100), null, "past the end of the last function");
    assert.strictEqual(nearestFunction(functions, 0x07000000), null, "below the first function");
    assert.strictEqual(nearestFunction([], 0x08000000), null);

    scenario("Deduplicate large groups by name, address and size without losing ambiguity", () => {
        const group = Array.from({ length: 4096 }, (_, i) => ({
            name: "state",
            value: 0x20000000 + i * 4,
            size: 4,
            info: 1
        }));
        const { symbols } = parseElfSymbols(
            buildElf32({
                sections: [{ name: ".bss", type: 8, addr: 0x20000000, flags: 3, size: group.length * 4 }],
                symbols: [...group, ...group, { ...group[0], size: 2 }]
            })
        );
        assert.strictEqual(symbols.length, group.length);
        assert.strictEqual(symbols[0].sameNameCount, group.length + 1);
        assert.strictEqual(symbols[0].addressAmbiguous, true);
        assert.strictEqual(symbols[1].addressAmbiguous, undefined);
    });

    scenario("Only defined global linker markers can grant heap writes", () => {
        const start = { name: "_heap_start", value: 0x20000100, size: 0, info: 0x10, section: 1 };
        const end = { name: "_heap_end", value: 0x20001000, size: 0, info: 0x10, section: 0xfff1 };
        const parse = (...symbols) =>
            parseElfSections(
                buildElf32({
                    sections: [{ name: ".bss", type: 8, flags: 3, addr: 0x20000000, size: 0x100 }],
                    symbols
                })
            ).runtimeRegions;
        for (const invalid of [{ info: 0 }, { info: 0x20 }, { info: 0x11 }, { section: 99 }, { size: 4 }]) {
            assert.strictEqual(parse({ ...start, ...invalid }, end), undefined);
            assert.strictEqual(parse(start, { ...end, ...invalid }), undefined);
        }
        const unrelated = { name: "end", value: 0x20000000, size: 4, info: 0x01, section: 1 };
        assert.strictEqual(parse(start, end, unrelated)[0].writable, true);
    });

    scenario("Parse 32-bit RISC-V (CH32V) and Xtensa (ESP32) ELFs without ARM-only assumptions", () => {
        // CH32V / RV32: Flash at 0x00000000, $x mapping symbol ignored, RV32C 2-byte aligned function, _end.._eusrstack.
        const ch32v = buildElf32({
            machine: EM_RISCV,
            sections: [
                { name: ".text", flags: 0x6, addr: 0x00000000, size: 0x200 },
                { name: ".sdata", flags: 0x3, addr: 0x20000000, size: 0x10 },
                { name: ".sbss", type: 8, flags: 0x3, addr: 0x20000010, size: 0x10 }
            ],
            symbols: [
                { name: "$x", value: 0x00000000, size: 0, info: 0x00, section: 1 },
                { name: "g_ch32", value: 0x20000000, size: 4, info: 0x11, section: 2 },
                { name: "main", value: 0x00000100, size: 0x20, info: 0x12, section: 1 },
                { name: "rv16_helper", value: 0x00000122, size: 0x10, info: 0x12, section: 1 },
                { name: "_end", value: 0x20000020, size: 0, info: 0x10, section: 3 },
                { name: "_eusrstack", value: 0x20004000, size: 0, info: 0x10, section: 3 }
            ]
        });
        assert.strictEqual(readElf32Header(ch32v).machine, EM_RISCV);
        const rvParsed = parseElfSymbols(ch32v);
        assert.deepStrictEqual(rvParsed.warnings, []);
        assert.deepStrictEqual(
            rvParsed.symbols.map((symbol) => symbol.name),
            ["g_ch32"]
        );
        assert.deepStrictEqual(
            rvParsed.functions.map((fn) => [fn.name, fn.address]),
            [
                ["main", 0x00000100],
                ["rv16_helper", 0x00000122]
            ]
        );
        assert.deepStrictEqual(nearestFunction(rvParsed.functions, 0x00000124, EM_RISCV), {
            name: "rv16_helper",
            displayName: "rv16_helper",
            offset: 2
        });
        assert.deepStrictEqual(parseElfSections(ch32v).runtimeRegions, [
            { name: "heap-stack", writable: false, start: 0x20000020, end: 0x20004000 }
        ]);

        // ESP32 / Xtensa: IRAM at 0x40080000, odd function address preserved, _heap_start.._heap_end.
        const esp32 = buildElf32({
            machine: EM_XTENSA,
            sections: [
                { name: ".iram0.text", flags: 0x6, addr: 0x40080000, size: 0x100 },
                { name: ".dram0.data", flags: 0x3, addr: 0x3ffb0000, size: 0x100 },
                { name: ".dram0.bss", type: 8, flags: 0x3, addr: 0x3ffb0100, size: 0x0f00 }
            ],
            symbols: [
                { name: "g_esp", value: 0x3ffb0000, size: 4, info: 0x11, section: 2 },
                { name: "app_main", value: 0x40080003, size: 0x30, info: 0x12, section: 1 },
                { name: "_heap_start", value: 0x3ffb1000, size: 0, info: 0x10, section: 3 },
                { name: "_heap_end", value: 0x3ffe0000, size: 0, info: 0x10, section: 3 }
            ]
        });
        assert.strictEqual(readElf32Header(esp32).machine, EM_XTENSA);
        const xtParsed = parseElfSymbols(esp32);
        assert.deepStrictEqual(xtParsed.warnings, []);
        assert.strictEqual(xtParsed.functions[0].address, 0x40080003, "Xtensa odd function addresses stay intact");
        assert.deepStrictEqual(nearestFunction(xtParsed.functions, 0x40080006, EM_XTENSA), {
            name: "app_main",
            displayName: "app_main",
            offset: 3
        });
        assert.deepStrictEqual(
            nearestFunction([{ name: "arm_fn", address: 0x08000000, size: 0x20 }], 0x08000005, EM_ARM),
            { name: "arm_fn", displayName: "arm_fn", offset: 4 },
            "explicit EM_ARM still clears the Thumb bit"
        );
        assert.deepStrictEqual(parseElfSections(esp32).runtimeRegions, [
            { name: "heap-stack", writable: true, start: 0x3ffb1000, end: 0x3ffe0000 }
        ]);

        // Unsupported ELF32 machine emits the generalized warning.
        const unsupported = buildElf32({
            machine: 0x3e,
            sections: [{ name: ".data", flags: 0x3, addr: 0x20000000, size: 4 }],
            symbols: [{ name: "x", value: 0x20000000, size: 4, info: 0x11, section: 1 }]
        });
        assert.deepStrictEqual(parseElfSymbols(unsupported).warnings, [
            "e_machine=0x3e 不是受支持的 32 位目标架构，解析结果可能不准确"
        ]);
    });

    console.log("ELF analyze tests passed");
})();
