"use strict";

const { scenario } = require("./helpers/scenario");

// Path parsing, leaf expansion, decoding and tree navigation of composite types (structs/arrays). All pure function
// tests driven by hand-written layouts and byte buffers, with no ELF/DWARF.
const assert = require("assert");
const { assertColumn, assertFields } = require("./helpers/assertions");
const {
    parseMemberPath,
    expandCompositeLeaves,
    decodeComposite,
    navigateCompositeTree,
    isScalarLeafNode
} = require("../src/elfSymbols");

// —— parseMemberPath ——
assert.deepStrictEqual(parseMemberPath("sensor.x"), { base: "sensor", segments: [{ kind: "member", name: "x" }] });
assert.deepStrictEqual(parseMemberPath("buf[0]"), { base: "buf", segments: [{ kind: "index", index: 0 }] });
assert.deepStrictEqual(parseMemberPath("buf[1:5]"), { base: "buf", segments: [{ kind: "range", start: 1, end: 5 }] });
assert.deepStrictEqual(parseMemberPath("buf[*]"), { base: "buf", segments: [{ kind: "all" }] });
assert.deepStrictEqual(parseMemberPath("s.pos.y"), {
    base: "s",
    segments: [
        { kind: "member", name: "pos" },
        { kind: "member", name: "y" }
    ]
});
assert.strictEqual(parseMemberPath(""), null);
assert.strictEqual(parseMemberPath("buf[abc]"), null, "non-numeric indexes are invalid");
assert.strictEqual(parseMemberPath("buf[-1]"), null, "negative indexes are invalid");
assert.strictEqual(parseMemberPath("buf[1x]"), null, "indexes with trailing characters are invalid");
assert.strictEqual(parseMemberPath("buf[3:1]"), null, "reversed or empty ranges are invalid");

// Struct layout: struct Sensor { i32 x@0; f32 y@4; u16 flags@8; }
const sensorLayout = {
    kind: "struct",
    typeName: "struct Sensor",
    byteSize: 12,
    members: [
        { name: "x", offset: 0, byteSize: 4, watchType: "i32", typeName: "int" },
        { name: "y", offset: 4, byteSize: 4, watchType: "f32", typeName: "float" },
        { name: "flags", offset: 8, byteSize: 2, watchType: "u16", typeName: "unsigned short" }
    ]
};
// x = -1 (0xFFFFFFFF), y = 110.0f (0x42DC0000), flags = 0x1234
const sensorBytes = [0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0xdc, 0x42, 0x34, 0x12, 0x00, 0x00];

const sym = { name: "sensor", address: 0x20000100, size: 12 };
// No path: expand every scalar leaf
const allLeaves = expandCompositeLeaves(sym, sensorLayout, null);
assert.deepStrictEqual(
    allLeaves.map((l) => [l.path, l.address, l.size, l.type]),
    [
        ["sensor.x", 0x20000100, 4, "i32"],
        ["sensor.y", 0x20000104, 4, "f32"],
        ["sensor.flags", 0x20000108, 2, "u16"]
    ]
);
// Single member path sensor.y -> one leaf at base + 4
const yLeaf = expandCompositeLeaves(sym, sensorLayout, parseMemberPath("sensor.y"));
assert.deepStrictEqual(yLeaf, [
    { name: "sensor", path: "sensor.y", address: 0x20000104, size: 4, type: "f32", typeName: "float" }
]);

// decodeComposite: struct decoding with absolute offsets
const sensorTree = decodeComposite(sensorBytes, sensorLayout);
assert.strictEqual(sensorTree.kind, "struct");
assert.strictEqual(sensorTree.members.length, 3);
assert.deepStrictEqual(sensorTree.members[0], {
    name: "x",
    offset: 0,
    value: -1,
    valueText: null,
    type: "i32",
    typeName: "int"
});
assert.deepStrictEqual(sensorTree.members[1], {
    name: "y",
    offset: 4,
    value: 110,
    valueText: null,
    type: "f32",
    typeName: "float"
});
assert.deepStrictEqual(sensorTree.members[2], {
    name: "flags",
    offset: 8,
    value: 0x1234,
    valueText: null,
    type: "u16",
    typeName: "unsigned short"
});

const bitfieldLayout = {
    kind: "struct",
    typeName: "struct Flags",
    byteSize: 4,
    members: [
        { name: "a", offset: 0, byteSize: 4, watchType: "u32", typeName: "unsigned int", bitOffset: 0, bitSize: 4 },
        { name: "b", offset: 0, byteSize: 4, watchType: "u32", typeName: "unsigned int", bitOffset: 4, bitSize: 4 }
    ]
};
const bitfieldTree = decodeComposite([0xba, 0, 0, 0], bitfieldLayout);
assertColumn(bitfieldTree.members, "value", [0x0a, 0x0b]);
assert.deepStrictEqual(
    expandCompositeLeaves({ name: "flags", address: 0x20000400, size: 4 }, bitfieldLayout, null).map((leaf) => [
        leaf.path,
        leaf.address,
        leaf.bitOffset,
        leaf.bitSize
    ]),
    [
        ["flags.a", 0x20000400, 0, 4],
        ["flags.b", 0x20000400, 4, 4]
    ],
    "bitfield leaves must preserve their containing word and bit slice"
);

// —— navigateCompositeTree + isScalarLeafNode ——
assert.strictEqual(navigateCompositeTree(sensorTree, null), sensorTree, "no path returns the whole tree");
const nodeY = navigateCompositeTree(sensorTree, parseMemberPath("sensor.y"));
assert.ok(isScalarLeafNode(nodeY));
assertFields(nodeY, { value: 110, offset: 4 });
assert.strictEqual(
    navigateCompositeTree(sensorTree, parseMemberPath("sensor.missing")),
    null,
    "a missing member returns null"
);
assert.strictEqual(isScalarLeafNode(sensorTree), false, "a struct node is not a scalar leaf");

// Array layout: u32 buf[4]
const arrayLayout = {
    kind: "array",
    typeName: "unsigned int[]",
    byteSize: 16,
    elementType: { typeName: "unsigned int", watchType: "u32", byteSize: 4, kind: "scalar" },
    dimensions: [4],
    totalElements: 4
};
// [10, 20, 300, 40000]
const arrBytes = [10, 0, 0, 0, 20, 0, 0, 0, 0x2c, 0x01, 0, 0, 0x40, 0x9c, 0, 0];
const arrTree = decodeComposite(arrBytes, arrayLayout);
assert.strictEqual(arrTree.kind, "array");
assert.deepStrictEqual(
    arrTree.elements.map((e) => [e.index, e.offset, e.value]),
    [
        [0, 0, 10],
        [1, 4, 20],
        [2, 8, 300],
        [3, 12, 40000]
    ]
);
// buf[2] -> scalar leaf
const el2 = navigateCompositeTree(arrTree, parseMemberPath("buf[2]"));
assert.ok(isScalarLeafNode(el2));
assertFields(el2, { value: 300, offset: 8 });
// buf[1:3] -> synthesized array subtree with only indexes 1 and 2
const rng = navigateCompositeTree(arrTree, parseMemberPath("buf[1:3]"));
assert.strictEqual(rng.kind, "array");
assertColumn(rng.elements, "index", [1, 2]);
assert.strictEqual(rng.offset, 4, "a range subtree takes the first element's offset");
// buf[*] -> the whole array
const allEl = navigateCompositeTree(arrTree, parseMemberPath("buf[*]"));
assert.strictEqual(allEl, arrTree);

// Array leaf expansion: buf[1:3]
const arrSym = { name: "buf", address: 0x20000200, size: 16 };
const rngLeaves = expandCompositeLeaves(arrSym, arrayLayout, parseMemberPath("buf[1:3]"));
assert.deepStrictEqual(
    rngLeaves.map((l) => [l.path, l.address, l.type]),
    [
        ["buf[1]", 0x20000204, "u32"],
        ["buf[2]", 0x20000208, "u32"]
    ]
);
assert.deepStrictEqual(
    expandCompositeLeaves(arrSym, arrayLayout, parseMemberPath("buf[4]")),
    [],
    "an index equal to the array length is rejected"
);
assert.deepStrictEqual(
    expandCompositeLeaves(arrSym, arrayLayout, parseMemberPath("buf[1:5]")),
    [],
    "a range past the array length is rejected"
);

// Array of structs: expansion, decoding and deep path navigation
const sensorArrayLayout = {
    kind: "array",
    typeName: "struct Sensor[]",
    byteSize: 24,
    elementType: {
        typeName: "struct Sensor",
        watchType: "",
        byteSize: 12,
        kind: "struct",
        compositeLayout: sensorLayout
    },
    dimensions: [2],
    totalElements: 2
};
const structWithArrayLayout = {
    kind: "struct",
    typeName: "struct WithArray",
    byteSize: 20,
    members: [
        { name: "tag", offset: 0, byteSize: 4, watchType: "u32", typeName: "unsigned int" },
        {
            name: "arr",
            offset: 4,
            byteSize: 16,
            watchType: "",
            typeName: "unsigned int[]",
            compositeLayout: arrayLayout
        }
    ]
};
assert.deepStrictEqual(
    expandCompositeLeaves(
        { name: "s", address: 0x20000300, size: 20 },
        structWithArrayLayout,
        parseMemberPath("s.arr[1:3]")
    ).map((leaf) => [leaf.path, leaf.address]),
    [
        ["s.arr[1]", 0x20000308],
        ["s.arr[2]", 0x2000030c]
    ],
    "a range below a struct member must be consumed exactly once"
);
const sensorArrayBytes = Buffer.concat([Buffer.from(sensorBytes), Buffer.from(sensorBytes)]);
const sensorArrayTree = decodeComposite(sensorArrayBytes, sensorArrayLayout);
assertFields(sensorArrayTree.elements[1].members[1], { value: 110, offset: 16 });
const arrayMember = navigateCompositeTree(sensorArrayTree, parseMemberPath("sensors[1].y"));
assert.ok(isScalarLeafNode(arrayMember));
assert.strictEqual(arrayMember.offset, 16);
assert.deepStrictEqual(
    expandCompositeLeaves(
        { name: "sensors", address: 0x20000400, size: 24 },
        sensorArrayLayout,
        parseMemberPath("sensors[1].y")
    ).map((l) => [l.path, l.address, l.type]),
    [["sensors[1].y", 0x20000410, "f32"]]
);
// A member access after a range or all selection of composite elements has no single layout to navigate, so nothing is
// produced; this pins that behaviour so no wrong address is ever generated.
assert.deepStrictEqual(
    expandCompositeLeaves(
        { name: "sensors", address: 0x20000400, size: 24 },
        sensorArrayLayout,
        parseMemberPath("sensors[0:2].y")
    ),
    []
);

// Too few bytes decode a scalar as null without throwing
const shortTree = decodeComposite([0xff, 0xff], sensorLayout);
assert.strictEqual(shortTree.members[0].value, null);

const wideLayout = {
    kind: "struct",
    typeName: "struct Wide",
    byteSize: 16,
    members: [
        { name: "count", offset: 0, byteSize: 8, watchType: "u64", typeName: "unsigned long long" },
        { name: "delta", offset: 8, byteSize: 8, watchType: "i64", typeName: "long long" }
    ]
};
const wideBytes = Buffer.alloc(16);
wideBytes.writeBigUInt64LE(18446744073709551615n, 0);
wideBytes.writeBigInt64LE(-9223372036854775808n, 8);
const wideTree = decodeComposite(wideBytes, wideLayout);
assert.strictEqual(wideTree.members[0].valueText, "18446744073709551615");
assert.strictEqual(wideTree.members[1].valueText, "-9223372036854775808");

// Skill script variableSpecs: path syntax is not split at ':' into a type
scenario("Reject invalid composite paths and out-of-bounds expansion", () => {
    const { expandCompositeLeaves, parseMemberPath } = require("../src/elfSymbols");
    const symbol = { name: "sensor", address: 0x20000000, size: 4 };
    const layout = { kind: "struct", byteSize: 4, members: [{ name: "x", offset: 0, byteSize: 4, watchType: "u32" }] };
    assert.deepStrictEqual(expandCompositeLeaves(symbol, layout, parseMemberPath("sensor.x.invalid")), []);
    const array = {
        kind: "array",
        byteSize: 4,
        totalElements: 4,
        elementType: { byteSize: 1, watchType: "u8", kind: "scalar" }
    };
    assert.deepStrictEqual(expandCompositeLeaves(symbol, array, parseMemberPath("sensor[0].x")), []);
    assert.throws(() => expandCompositeLeaves(symbol, { ...array, totalElements: 100000000 }, null), /budget/);
    assert.throws(() => expandCompositeLeaves({ ...symbol, address: 0xffffffff }, layout, null), /budget/);
    assert.throws(
        () => expandCompositeLeaves(symbol, { ...layout, members: [{ ...layout.members[0], offset: 4 }] }, null),
        /budget/
    );
});

scenario("Decode real ARM bitfields, UTF characters and anonymous union members", () => {
    const zlib = require("zlib");
    const dwarf = require("../src/dwarf");
    const elf = require("../src/elfSymbols");
    const { ElfService } = require("../src/services/elfService");
    const fixtures = require("./fixtures/cpp-review/elf.json");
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
        const bytesOf = (name) => {
            const symbol = byName.get(name);
            const section = elf
                .parseElfSections(buffer)
                .sections.find(
                    (section) => symbol.address >= section.addr && symbol.address < section.addr + section.size
                );
            const offset = section.offset + symbol.address - section.addr;
            return buffer.subarray(offset, offset + symbol.size);
        };
        assertColumn(elf.decodeComposite(bytesOf("bits"), parsed.layouts.get("bits")).members, "value", [1, 2, 3]);
        assertColumn(elf.decodeComposite(bytesOf("packed"), parsed.layouts.get("packed")).members, "value", [3, -2]);
        assertColumn(elf.decodeComposite(bytesOf("utfbox"), parsed.layouts.get("utfbox")).members, "value", [90, 90]);
        const anon = byName.get("anon");
        assert.strictEqual(
            elf.expandCompositeLeaves(anon, anon.compositeLayout, elf.parseMemberPath("anon.a"))[0].address,
            anon.address
        );
        assert.strictEqual(
            elf.navigateCompositeTree(
                elf.decodeComposite(bytesOf("anon"), anon.compositeLayout),
                elf.parseMemberPath("anon.a")
            ).value,
            7
        );
    }
});

{
    // Compact elementType in decodeComposite, object-map paging in resultPages, and exact u64/-0 summaries.
    const nestedLayout = {
        kind: "array",
        typeName: "Item[2]",
        byteSize: 16,
        totalElements: 2,
        dimensions: [2],
        elementType: {
            kind: "struct",
            typeName: "Item",
            byteSize: 8,
            compositeLayout: {
                kind: "struct",
                typeName: "Item",
                byteSize: 8,
                members: [
                    { name: "a", offset: 0, byteSize: 4, watchType: "u32", kind: "scalar" },
                    { name: "b", offset: 4, byteSize: 4, watchType: "u32", kind: "scalar" }
                ]
            }
        }
    };
    const decoded = decodeComposite(Buffer.alloc(16), nestedLayout, { name: "items" });
    assert.strictEqual(decoded.elementType.compositeLayout, undefined, "decoded array must not duplicate DWARF schema");

    const { createResultPages } = require("../src/mcp/resultPages");
    const { FakeClock } = require("./helpers/fake-clock");
    const pages = createResultPages(new FakeClock());
    const hugeValues = {};
    for (let i = 0; i < 60; i++) hugeValues[`v_${i}`] = { payload: "x".repeat(1200), index: i };
    const p1 = pages.first("scope", { timestamp: 1, values: hugeValues }, "variables.read");
    assert.ok(p1.resultCursor, "oversized values map must paginate");
    assert.ok(p1.values && !p1.jsonPart, "values map uses structured object pagination instead of raw jsonPart");
    assert.strictEqual(p1.resultTotal, 60);
    const p2 = pages.read("scope", p1.resultCursor);
    assert.ok(p2.values && Object.keys(p2.values).length > 0);

    const { newSummary, addValue } = require("../src/services/agentHistory");
    const u64Summary = newSummary();
    addValue(u64Summary, "18446744073709551614");
    addValue(u64Summary, "18446744073709551615");
    assert.strictEqual(u64Summary.count, 2);
    assert.strictEqual(u64Summary.nonNumeric, 0);
    assert.strictEqual(u64Summary.min, "18446744073709551614");
    assert.strictEqual(u64Summary.max, "18446744073709551615");
    assert.strictEqual(u64Summary.last, "18446744073709551615");

    const negZeroSummary = newSummary();
    addValue(negZeroSummary, -0);
    assert.ok(Object.is(negZeroSummary.min, -0));
    assert.ok(Object.is(negZeroSummary.max, -0));
    assert.ok(Object.is(negZeroSummary.last, -0));
}

console.log("Composite decode & navigation tests passed");
