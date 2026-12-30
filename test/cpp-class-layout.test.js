"use strict";

const { scenario } = require("./helpers/scenario");

// Synthetic DWARF for C++ class/inheritance layouts: plain classes, single inheritance, same-name ambiguity under
// multiple inheritance, unobservable virtual bases, nested objects and arrays, @baseN path navigation, invalid layouts
// and budget rejection.
const assert = require("assert");
const c = require("../src/dwarf/constants");

const { validateComposite } = require("../src/compositeValidation");

// Small helper building a { dies, childrenMap, variables } fixture.

// Invalid layout: an out-of-range offset is rejected by validateComposite
{
    const bad = {
        kind: "class",
        typeName: "class Bad",
        byteSize: 4,
        members: [{ name: "x", offset: 8, byteSize: 4, watchType: "i32", kind: "scalar" }]
    };
    assert.throws(() => validateComposite(bad, 4), { code: "INVALID_COMPOSITE_LAYOUT" });
}

scenario("Parse virtual inheritance without inventing constant offsets", () => {
    const { parseDwarfInternal } = require("../src/dwarf/parser");
    const { buildDwarfElf } = require("./helpers/elf-fixture");
    {
        assert.strictEqual(c.DW_AT_virtuality, 0x4c, "DW_AT_virtuality must be 0x4c per DWARF standard");

        // Builds DWARF with DW_AT_virtuality=1 and complex DW_AT_data_member_location expressions
        function u32(v) {
            return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
        }
        const di = [];
        di.push(...u32(0)); // unit_length placeholder
        di.push(4, 0); // version = 4
        di.push(...u32(0)); // abbrev_offset = 0
        di.push(4); // address_size = 4
        di.push(1); // CU abbrev 1
        di.push(2, 4); // base class: byte_size=4
        // inheritance: typeRef=@12, virtuality=1, data_member_location = exprloc [0x12, 0x06] (DW_OP_dup, DW_OP_deref)
        di.push(3, ...u32(12), 1, 2, 0x12, 0x06);
        di.push(4, 8); // derived class: byte_size=8, childrenMap=[14]
        di.push(0); // end CU
        const unitLen = di.length - 4;
        di[0] = unitLen & 0xff;
        di[1] = (unitLen >>> 8) & 0xff;
        di[2] = (unitLen >>> 16) & 0xff;
        di[3] = (unitLen >>> 24) & 0xff;

        const abbrev = Buffer.from([
            1,
            0x11,
            1,
            0,
            0, // compile_unit
            2,
            0x02,
            0,
            0x0b,
            0x0b,
            0,
            0, // class_type: byte_size(data1)
            3,
            0x1c,
            0,
            0x49,
            0x13,
            0x4c,
            0x0b,
            0x38,
            0x18,
            0,
            0, // inheritance: typeRef(ref4), virtuality(data1), data_member_location(exprloc)
            4,
            0x02,
            1,
            0x0b,
            0x0b,
            0,
            0, // class_type: byte_size(data1) with children
            0
        ]);

        const debugInfo = Buffer.from(di);
        const elf = buildDwarfElf(debugInfo, abbrev, { layout: { tableAlignment: 1 } });

        const parsedElf = parseDwarfInternal(elf);
        const inheritanceDie = parsedElf.dies.get(14);
        assert.ok(inheritanceDie, "inheritance DIE must be parsed");
        assert.strictEqual(inheritanceDie.virtuality, 1, "virtuality attribute 0x4c must be parsed as 1");
        assert.strictEqual(
            inheritanceDie.memberOffset,
            undefined,
            "complex exprloc must not be erroneously parsed as ULEB 18"
        );
    }
});

scenario("Resolve safe scoped declarations to class definitions", () => {
    const { parseDwarf } = require("../src/dwarf");
    const { parseDwarfInternal } = require("../src/dwarf/parser");
    const { buildCompositeLayouts, buildVariableTypes } = require("../src/dwarf/types");
    const {
        attr,
        base,
        composite,
        declaration,
        fixture,
        member,
        nameAttr,
        node,
        pointer,
        typeAttr,
        variable
    } = require("./helpers/dwarf-tree");
    function declarationTests() {
        for (const version of [4, 5]) {
            const inner = composite(
                "inner-def",
                "",
                8,
                [member("x", "x", "int-a", 0), member("y", "y", "short", 4)],
                c.DW_TAG_structure_type
            );
            inner.attrs.push(attr(c.DW_AT_specification, 0x13, "inner-decl"));
            const f = fixture(
                [
                    [
                        base("int-a"),
                        base("short", "short int", 2),
                        declaration("axis-decl", "Axis"),
                        node(
                            "axis-array",
                            c.DW_TAG_array_type,
                            [typeAttr("axis-decl")],
                            [node("axis-range", c.DW_TAG_subrange_type, [attr(c.DW_AT_count, 0x0b, 1)])]
                        ),
                        node("alias", c.DW_TAG_typedef, [nameAttr("AxisAlias"), typeAttr("axis-decl")]),
                        pointer("inner-ptr", "inner-decl"),
                        composite(
                            "outer",
                            "Outer",
                            8,
                            [
                                declaration("inner-decl", "Inner", c.DW_TAG_structure_type),
                                member("p", "p", "inner-ptr", 0),
                                member("k", "k", "int-a", 4)
                            ],
                            c.DW_TAG_structure_type
                        ),
                        inner,
                        variable("axes", "axis-array"),
                        variable("alias_g", "alias", 0x20000020),
                        variable("inner_g", "inner-def", 0x20000030),
                        variable("outer_g", "outer", 0x20000040)
                    ],
                    [
                        base("int-b"),
                        base("float", "float", 4, c.DW_ATE_float),
                        composite("axis-def", "Axis", 12, [member("a", "a", "int-b", 4), member("b", "b", "float", 8)])
                    ]
                ],
                { version }
            );
            const parsed = parseDwarfInternal(f.buffer);
            assert.strictEqual(parsed.dies.get(f.offsets.get("axis-array")).typeRef, f.offsets.get("axis-def"));
            assert.strictEqual(parsed.dies.get(f.offsets.get("alias")).typeRef, f.offsets.get("axis-def"));
            assert.strictEqual(
                parsed.dies.get(f.offsets.get("axis-decl")).tag,
                c.DW_TAG_class_type,
                "retain declaration tag"
            );
            const result = parseDwarf(f.buffer, { runtime: true });
            assert.deepStrictEqual(result.diagnostics, []);
            const axis = result.layouts.get("axes").elementType;
            assert.strictEqual(axis.byteSize, 12);
            assert.deepStrictEqual(
                axis.compositeLayout.members.map((entry) => entry.name),
                ["a", "b"]
            );
            assert.strictEqual(result.types.get("inner_g").typeName, "struct Outer::Inner");
            assert.strictEqual(result.layouts.get("inner_g").typeName, "struct Outer::Inner");
            const runtime = result.layouts.get("outer_g").runtimeLayout;
            assert(
                runtime.types.some(
                    (entry) => entry.kind === "class" && entry.typeName === "Outer::Inner" && entry.byteSize === 8
                )
            );
        }
        const candidateFixture = ({
            sizes = [4],
            fieldKinds = [],
            tags = [],
            local = null,
            definitionLocal = null,
            sameCU = false,
            count = sizes.length,
            memberCount = 1
        } = {}) => {
            const decl = declaration("decl", "Thing");
            const wrap = (die, kind, id) =>
                !kind
                    ? die
                    : node(
                          id,
                          kind === "anonymous" ? c.DW_TAG_namespace : kind === "function" ? c.DW_TAG_subprogram : 0x0b,
                          [],
                          [die]
                      );
            const scoped = [decl];
            if (sameCU) scoped.push(composite("same", "Thing", 4, [member("same-x", "x", "first-int", 0)]));
            const first = [
                base("first-int"),
                ...(local ? [wrap(scoped[0], local, "private-decl")] : scoped),
                variable("thing", "decl")
            ];
            if (local && sameCU) first[1].children.push(scoped[1]);
            const units = [first];
            for (let index = 0; index < count; index++)
                units.push([
                    base(
                        "int-" + index,
                        fieldKinds[index] || "int",
                        4,
                        fieldKinds[index] === "float" ? c.DW_ATE_float : c.DW_ATE_signed
                    ),
                    wrap(
                        composite(
                            "def-" + index,
                            "Thing",
                            sizes[index % sizes.length],
                            Array.from({ length: memberCount }, (_, field) =>
                                member(
                                    "field-" + index + "-" + field,
                                    field ? "x" + field : "x",
                                    "int-" + index,
                                    field * 4
                                )
                            ),
                            tags[index] || c.DW_TAG_class_type
                        ),
                        definitionLocal,
                        "private-def-" + index
                    )
                ]);
            return fixture(units);
        };
        for (const options of [
            {},
            { sizes: [4, 4] },
            { sizes: [4, 4], tags: [c.DW_TAG_structure_type, c.DW_TAG_class_type] },
            { sizes: [8], sameCU: true },
            { sizes: [4], sameCU: true, local: "anonymous" }
        ]) {
            const f = candidateFixture(options);
            const layout = parseDwarf(f.buffer).layouts.get("thing");
            assert(layout, JSON.stringify(options));
            assert.strictEqual(layout.byteSize, 4);
            assert.strictEqual(layout.members[0].name, "x");
        }
        for (const options of [
            { sizes: [4, 8] },
            { sizes: [4, 4], fieldKinds: ["int", "float"] },
            { local: "anonymous" },
            { local: "function" },
            { local: "block" },
            { definitionLocal: "anonymous" },
            { sizes: [4], tags: [c.DW_TAG_union_type] },
            { sizes: [4], count: 65 },
            { sizes: [36000, 36000], memberCount: 9000 }
        ]) {
            const f = candidateFixture(options);
            const parsed = parseDwarfInternal(f.buffer);
            assert.strictEqual(
                parsed.variables[0].typeRef,
                f.offsets.get("decl"),
                "unsafe or over-budget association " + JSON.stringify(options)
            );
            assert.strictEqual(parsed.dies.get(f.offsets.get("decl")).isDecl, true);
        }
        // Same-CU lookup must retain the actual anonymous/function scope identity.
        const distinctScope = fixture([
            [
                base("int"),
                node("anon", c.DW_TAG_namespace, [], [declaration("decl", "Thing")]),
                composite("public", "Thing", 4, [member("x", "x", "int", 0)]),
                variable("private", "decl")
            ]
        ]);
        assert.strictEqual(parseDwarf(distinctScope.buffer).layouts.has("private"), false);
        const enumeration = fixture([
            [declaration("enum-decl", "Mode", c.DW_TAG_enumeration_type), variable("mode", "enum-decl")],
            [
                node(
                    "enum-def",
                    c.DW_TAG_enumeration_type,
                    [nameAttr("Mode"), attr(c.DW_AT_byte_size, 0x0b, 4), attr(c.DW_AT_encoding, 0x0b, c.DW_ATE_signed)],
                    [node("enum-value", c.DW_TAG_enumerator, [nameAttr("negative"), attr(0x1c, 0x0d, -1)])]
                )
            ]
        ]);
        assert.strictEqual(parseDwarf(enumeration.buffer).types.get("mode").enumInfo.entries[0].value, "-1");

        // Direct DIE consumers also prefer the sole definition before comparing size.
        for (const reversed of [false, true]) {
            const dies = new Map([
                [1, { tag: c.DW_TAG_class_type, name: "Thing", isDecl: true }],
                [2, { tag: c.DW_TAG_class_type, name: "Thing", byteSize: 4 }]
            ]);
            const variables = [
                { name: "thing", typeRef: 1 },
                { name: "thing", typeRef: 2 }
            ];
            if (reversed) variables.reverse();
            const parsed = { dies, childrenMap: new Map(), variables };
            assert.strictEqual(buildCompositeLayouts(parsed).get("thing").byteSize, 4);
            assert.strictEqual(buildVariableTypes(parsed).get("thing").ambiguous, undefined);
        }
    }
    declarationTests();
});

scenario("Accept only complete constant member location expressions", () => {
    const { parseDwarfInternal } = require("../src/dwarf/parser");
    const { buildDwarfElf } = require("./helpers/elf-fixture");
    function memberExpressionElf(expression) {
        const info = Buffer.concat([
            Buffer.from([0, 0, 0, 0, 4, 0, 0, 0, 0, 0, 4, 1, 2, expression.length]),
            Buffer.from(expression),
            Buffer.from([0])
        ]);
        info.writeUInt32LE(info.length - 4);
        const abbrev = Buffer.from([1, 0x11, 1, 0, 0, 2, 0x0d, 0, 0x38, 0x18, 0, 0, 0]);
        return buildDwarfElf(info, abbrev, {
            machine: 0,
            layout: { type: 0, version: 0, tableAlignment: 1 }
        });
    }
    for (const { name, expression, offset } of [
        { name: "zero constant offset", expression: [0x23, 0], offset: 0 },
        { name: "multi-byte constant offset", expression: [0x23, 0x80, 1], offset: 128 }
    ]) {
        assert.strictEqual(parseDwarfInternal(memberExpressionElf(expression)).dies.get(12).memberOffset, offset, name);
    }
    for (const expression of [
        [0x23],
        [0x23, 0x80],
        [0x23, 0, 0x06],
        [0x12, 0x06],
        [0x23, ...Array(9).fill(0xff), 0x01]
    ]) {
        const member = parseDwarfInternal(memberExpressionElf(expression)).dies.get(12);
        assert.strictEqual(member.memberOffset, undefined);
        assert.strictEqual(member.memberLocationUnsupported, true);
    }
});

scenario("Read real ARM DWARF4/5 static, inline, virtual and pointer metadata", () => {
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
        assert.deepStrictEqual(parsed.diagnostics, []);
        assert.deepStrictEqual(
            parsed.layouts.get("plain").members.map((member) => member.name),
            ["x"]
        );
        assert.deepStrictEqual(
            parsed.layouts.get("inlinePacket").members.map((member) => member.name),
            ["value"]
        );
        assert.ok(parsed.layouts.get("virtualObject").members[0].unobservable);
        for (const name of ["reference", "rvalueReference", "memberPointer", "methodPointer"]) {
            assert.strictEqual(byName.get(name).hasDwarfWriteType, false);
        }
        assert.strictEqual(byName.get("methodPointer").watchType, "u64", "ARM member function pointers occupy 8 bytes");
    }
});

console.log("C++ class layout tests passed");
