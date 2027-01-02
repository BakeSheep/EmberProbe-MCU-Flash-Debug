"use strict";
// On-demand pointer dereference: only explicit, user-requested `.value` paths follow raw
// pointers outside STL, never into void/function/incomplete targets, always read-only and
// within the runtime address whitelist and read budget.
const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { assertColumn, assertFields, rejectsCode, throwsCode } = require("./helpers/assertions");
const zlib = require("zlib");
const dwarf = require("../src/dwarf");
const elf = require("../src/elfSymbols");
const { ElfService } = require("../src/services/elfService");
const { RuntimeObjectReader } = require("../src/services/runtimeObjectReader");
const { normalizeWatchList } = require("../src/validation");
const { memberPathSegments, pointerDerefEntry, runtimeWatchEntry } = require("../src/webview/runtime");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { render } = require("./helpers/render-webview");
const { loadProvider } = require("./helpers/load-provider");
const { getModernWebviewContent } = require("../src/modernView");
const { getLiveWatchContent } = require("../src/liveWatchView");

assert.deepStrictEqual(memberPathSegments("motor.@base0.parent->x[3]"), {
    base: "motor",
    segments: [
        { kind: "member", name: "@base0" },
        { kind: "member", name: "parent" },
        { kind: "dereference" },
        { kind: "member", name: "x" },
        { kind: "index", index: 3 }
    ]
});
assert.deepStrictEqual(memberPathSegments("counter"), { base: "counter", segments: [] });
assert.strictEqual(memberPathSegments("motor.bad-name"), null);

const fixture = require("./fixtures/pointer-classes/elf.json");
const { writePlan } = require("../src/services/agentPlans");
(async () => {
    for (const version of [4, 5]) {
        const buffer = zlib.inflateSync(Buffer.from(fixture[`dwarf${version}`], "base64"));
        const parsed = dwarf.parseDwarf(buffer, { runtime: true });
        const result = elf.parseElfSymbols(buffer);
        new ElfService({ elfSymbols: elf, t: (key) => key })._enrich(
            result,
            parsed.types,
            parsed.layouts,
            parsed.displayNames
        );
        const symbols = result.symbols;
        const symbol = (name) => symbols.find((entry) => entry.name === name);
        const motor = symbol("motor");
        const fleet = symbol("fleet");

        // Plain pointer members stay address values unless the path explicitly dereferences.
        assert.strictEqual(runtimeWatchEntry("motor", motor), null);
        assert.strictEqual(
            runtimeWatchEntry("motor.@base0.parent.x", motor, memberPathSegments("motor.@base0.parent.x").segments),
            null,
            "member access through a pointer requires an explicit dereference"
        );
        const parent = pointerDerefEntry("motor.@base0.parent", motor);
        assertFields(parent, { name: "motor.@base0.parent.value", derefPath: true });
        assert.strictEqual(parent.runtimeStaticPointers, true, "pointers inside the target are not chased");
        assertFields(parent, { isComposite: true, displayName: "*motor.@base0.parent" });
        const arrow = runtimeWatchEntry(
            "motor.@base0.parent->x",
            motor,
            memberPathSegments("motor.@base0.parent->x").segments
        );
        assertFields(arrow, { type: "i32", derefPath: true });
        for (const opaque of ["motor.@base0.userData", "motor.@base0.onClick", "fleet.handle"])
            assert.strictEqual(
                pointerDerefEntry(opaque, symbol(opaque.split(".")[0])),
                null,
                `${opaque} has no safe target`
            );
        assert.strictEqual(pointerDerefEntry("motor.speed", motor), null, "non-pointers cannot be dereferenced");
        assert.strictEqual(pointerDerefEntry("motor.@base0.parent", fleet), null, "the base symbol must match");
        const label = pointerDerefEntry("motor.@base0.label", motor);
        assert.ok(["u8", "i8"].includes(label.type));
        assert.strictEqual(label.isComposite, false);
        const counter = pointerDerefEntry("counterPtr", symbol("counterPtr"));
        assertFields(counter, { type: "i32", displayName: "*counterPtr" });

        // The host re-validates saved entries by name, independently of webview metadata.
        const normalized = normalizeWatchList(
            [
                { name: "motor.@base0.parent.value" },
                { name: "motor.@base0.userData.value" },
                { name: "counterPtr.value" },
                { name: "motor.@base0.parent.x" }
            ],
            symbols
        );
        assertColumn(normalized, "name", ["motor.@base0.parent.value", "counterPtr.value"]);
        assert.ok(normalized.every((entry) => entry.derefPath && entry.runtimeLayout));

        // Runtime reads: one level of target, nested pointers stay addresses, char strings preview.
        const ram = { start: 0x20000000, end: 0x20000000 + 0x1000 };
        const flash = { start: 0x08000000, end: 0x08000000 + 0x400 };
        const memory = new Map();
        const region = (range) => {
            if (!memory.has(range.start)) memory.set(range.start, Buffer.alloc(range.end - range.start));
            return memory.get(range.start);
        };
        const locate = (address) => [ram, flash].find((range) => address >= range.start && address < range.end);
        const write32 = (address, value) =>
            region(locate(address)).writeUInt32LE(value >>> 0, address - locate(address).start);
        const reads = [];
        const read = async (address, size) => {
            reads.push([address, size]);
            const range = locate(address);
            return region(range).subarray(address - range.start, address - range.start + size);
        };
        const leaves = elf.expandCompositeLeaves({ ...motor, address: ram.start }, motor.compositeLayout, null);
        const offset = (path) => leaves.find((leaf) => leaf.path === path).address - ram.start;
        const other = ram.start + 0x200;
        write32(ram.start + offset("motor.@base0.parent"), other);
        write32(other + offset("motor.@base0.x"), 41);
        write32(other + offset("motor.@base0.parent"), ram.start);
        write32(ram.start + offset("motor.@base0.label"), flash.start + 0x10);
        region(flash).write("motor\0", 0x10, "latin1");
        const item = (entry) => ({ ...entry, address: ram.start, runtimeRanges: [ram, flash] });

        const tree = await new RuntimeObjectReader(item(parent), read).sample();
        assert.strictEqual(tree.typeName, "Widget", "the target is read with the pointer's static type");
        assert.strictEqual(tree.members.find((member) => member.name === "x").value, 41);
        const nested = tree.members.find((member) => member.name === "parent");
        assert.strictEqual(nested.kind, "scalar", "pointers inside the target remain address leaves");
        assert.strictEqual(nested.value, ram.start);
        assert.strictEqual(nested.isPointer, true);
        assert.ok(!reads.some(([address]) => address === ram.start + offset("motor.@base0.x")), "no second level");

        const text = await new RuntimeObjectReader(item(label), read).sample();
        assert.strictEqual(text.valueText, '"motor"');
        assert.strictEqual(text.value, "m".charCodeAt(0));
        assert.strictEqual(text.stringPreview, true);
        region(flash).write('tab\there\x01"q', 0x10, "latin1");
        region(flash).fill(0x41, 0x1b, 0x40);
        const escaped = await new RuntimeObjectReader(item(label), read).sample();
        assert.ok(escaped.valueText.startsWith('"tab\\x09here\\x01\\"q'));
        assert.ok(escaped.valueText.endsWith("…"), "an unterminated string is marked as truncated");

        write32(ram.start + offset("motor.@base0.parent"), 0);
        await rejectsCode(new RuntimeObjectReader(item(parent), read).sample(), "LIVE_NULL_POINTER");
        write32(ram.start + offset("motor.@base0.parent"), 0x40000000);
        reads.length = 0;
        await assert.rejects(new RuntimeObjectReader(item(parent), read).sample(), {
            code: "LIVE_ADDRESS_NOT_RAM",
            details: { targetAddress: "0x40000000" }
        });
        assert.ok(!reads.some(([address]) => address >= 0x40000000), "MMIO targets are rejected before reading");
        write32(ram.start + offset("motor.@base0.label"), flash.end - 3);
        region(flash).write("abc", flash.end - flash.start - 3, "latin1");
        const clamped = await new RuntimeObjectReader(item(label), read).sample();
        assert.strictEqual(clamped.valueText, '"abc"…', "string previews never read past a verified range");
        // Both webviews offer the expansion toggle only on dereferenceable data pointers.
        const bytes = Buffer.alloc(motor.size);
        bytes.writeUInt32LE(
            motor.address,
            leaves.find((leaf) => leaf.path === "motor.@base0.parent").address - ram.start
        );
        const sampleTree = elf.decodeComposite(bytes, motor.compositeLayout, motor);
        for (const sidebar of [false, true]) {
            const expanded = { motor: true, "motor.@base0": true };
            const view = sidebar
                ? render(getModernWebviewContent({}, "en"), { sbExpanded: expanded })
                : render(getLiveWatchContent({}, "en"), { expanded });
            const saveType = sidebar ? "saveSidebarWatch" : "saveWatch";
            const saved = () => view.messages.findLast((message) => message.type === saveType).items;
            const toggle = (path) => view.document.querySelector('.pointer-toggle[data-path="' + path + '"]');
            try {
                view.send({ type: sidebar ? "sidebarWatchList" : "watchList", items: [motor] });
                view.send({ type: "liveCompositeSample", samples: [{ name: "motor", tree: sampleTree }] });
                assert.strictEqual(view.document.querySelectorAll(".pointer-follow").length, 0);
                const toggles = [...view.document.querySelectorAll(".pointer-toggle")].map(
                    (button) => button.dataset.path
                );
                assert.ok(toggles.includes("motor.@base0.parent"));
                assert.ok(toggles.includes("motor.@base0.label"));
                for (const opaque of ["motor.@base0.userData", "motor.@base0.onClick", "motor.rxBuffer.x"])
                    assert.ok(!toggles.includes(opaque), opaque + " has no expansion toggle");
                toggle("motor.@base0.parent").click();
                const added = saved().find((entry) => entry.name === "motor.@base0.parent.value");
                assert.ok(added?.runtimeLayout, "expanding adds a runtime watch for the target");
                assertFields(added, { runtimeStaticPointers: true, derefPath: true });
                assert.strictEqual(saved().filter((entry) => entry.name === added.name).length, 1);
                // The pointee is drawn below its pointer row, not as another watch card.
                const host = view.document.querySelector('[data-path="motor.@base0.parent"]').nextElementSibling;
                assert.ok(host.classList.contains("pointer-pointee") && host.classList.contains("open"));
                assert.strictEqual(toggle("motor.@base0.parent").getAttribute("aria-expanded"), "true");
                assert.strictEqual(
                    sidebar
                        ? view.document.getElementById("watchCount").textContent
                        : String(view.document.querySelectorAll(".var-card").length),
                    "1"
                );
                toggle("motor.@base0.parent").click();
                assert.ok(
                    !saved().some((entry) => entry.name === added.name),
                    "collapsing removes the target watch and its reads"
                );
                assert.strictEqual(toggle("motor.@base0.parent").getAttribute("aria-expanded"), "false");
                view.assertHealthy?.();
            } finally {
                view.close();
            }
        }

        // Dereferenced targets are never write destinations.
        const temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "emberprobe-deref-"));
        try {
            const file = path.join(temporary, "fixture.elf");
            fs.writeFileSync(file, buffer);
            result.elf = { path: file };
            result.memory = elf.parseElfSections(buffer);
            const Provider = loadProvider();
            const provider = Object.create(Provider.prototype);
            provider.readElfSymbols = () => result;
            for (const name of ["motor.@base0.parent.value.x", "motor.@base0.parent->x", "counterPtr.value"])
                assert.throws(
                    () => writePlan([{ name, value: 1 }], () => provider.readElfSymbols()),
                    (error) => !!error.code,
                    name + " must not be writable"
                );
            // Pointer members elsewhere in the object must not lock its fixed scalar members.
            assert.ok(motor.runtimeLayout || motor.compositeLayout?.runtimeLayout);
            const motorLeaves = elf.expandCompositeLeaves(motor, motor.compositeLayout, null);
            for (const name of ["motor.speed", "motor.@base0.x"]) {
                const [item] = writePlan([{ name, value: 1 }], () => provider.readElfSymbols()).items;
                assert.strictEqual(item.address, motorLeaves.find((leaf) => leaf.path === name).address, name);
            }
            throwsCode(
                () => writePlan([{ name: "motor.@base0.parent", value: 0 }], () => provider.readElfSymbols()),
                "WRITE_NOT_ALLOWED",
                "pointer storage stays read-only"
            );
        } finally {
            fs.rmSync(temporary, { recursive: true, force: true });
        }
    }
    await scenario(
        "Reject unaligned pointer deref, scope stringPreview to direct char*, and support *ptr / ptr[i]",
        async () => {
            const runtime = require("../src/webview/runtime");
            const { runtimeWatchEntry } = require("../src/services/runtimeWatch");
            assert.strictEqual(runtime.variableBaseName("p->field"), "p");
            assert.strictEqual(runtime.variableBaseName("foo.0->bar"), "foo.0");
            assert.strictEqual(runtime.isDescendantPath("p->field", "p"), true);
            assert.strictEqual(runtime.isDescendantPath("foo.0", "foo"), false);
            assert.deepStrictEqual(elf.parseMemberPath("*ptr"), { base: "ptr", segments: [{ kind: "dereference" }] });
            assert.deepStrictEqual(elf.parseMemberPath("(*ptr).x"), {
                base: "ptr",
                segments: [{ kind: "dereference" }, { kind: "member", name: "x" }]
            });
            assert.deepStrictEqual(elf.parseMemberPath("foo.0->bar"), {
                base: "foo.0",
                segments: [{ kind: "dereference" }, { kind: "member", name: "bar" }]
            });

            // RuntimeObjectReader: unaligned u32*, uint8_t* (no stringPreview), p->flags (no stringPreview), ptr[1], bitfield width.
            const mem = Buffer.alloc(64);
            const ram = { start: 0x20000000, end: 0x20000040 };
            mem.writeUInt32LE(0x20000015, 0); // unaligned u32*
            mem.writeUInt32LE(0x20000020, 4); // aligned u32* -> [10, 20]
            mem.writeUInt32LE(10, 0x20);
            mem.writeUInt32LE(20, 0x24);
            mem.writeUInt32LE(0x20000030, 8); // uint8_t* -> "ABCD"
            mem.write("ABCD\0", 0x30, "latin1");
            mem.writeUInt32LE(0x2000003c, 12); // struct { char flag; uint32_t b:8 @ bitOffset 24 } at 0x3c..0x3f (ends at RAM boundary!)
            mem[0x3c] = 65;
            mem[0x3f] = 0x5a;
            const read = async (address, size) => mem.subarray(address - ram.start, address - ram.start + size);

            const graph = {
                root: 0,
                types: [
                    {
                        kind: "class",
                        typeName: "Root",
                        byteSize: 16,
                        fields: [
                            { name: "badPtr", offset: 0, type: 1 },
                            { name: "arrPtr", offset: 4, type: 1 },
                            { name: "bytePtr", offset: 8, type: 3 },
                            { name: "structPtr", offset: 12, type: 5 }
                        ]
                    },
                    { kind: "pointer", typeName: "uint32_t*", byteSize: 4, target: 2, pointerTarget: "data" },
                    { kind: "scalar", typeName: "unsigned int", watchType: "u32", byteSize: 4 },
                    { kind: "pointer", typeName: "uint8_t*", byteSize: 4, target: 4, pointerTarget: "data" },
                    { kind: "scalar", typeName: "unsigned char", watchType: "u8", byteSize: 1 },
                    { kind: "pointer", typeName: "Tail*", byteSize: 4, target: 6, pointerTarget: "data" },
                    {
                        kind: "class",
                        typeName: "Tail",
                        byteSize: 4,
                        fields: [
                            { name: "flag", offset: 0, type: 7 },
                            { name: "bf", dataBitOffset: 24, bitOffset: 0, bitSize: 8, type: 2 }
                        ]
                    },
                    { kind: "scalar", typeName: "char", watchType: "i8", byteSize: 1 }
                ]
            };
            const sym = { name: "root", address: ram.start, size: 16, isComposite: true, runtimeLayout: graph };
            const makeItem = (path) => {
                const parsed = elf.parseMemberPath(path);
                const entry = runtimeWatchEntry(path, sym, parsed.segments);
                assert.ok(entry, `runtimeWatchEntry failed for ${path}`);
                return { ...entry, address: ram.start, runtimeRanges: [ram] };
            };

            await assert.rejects(new RuntimeObjectReader(makeItem("root.badPtr.value"), read).sample(), {
                code: "LIVE_POINTER_MISALIGNED",
                details: { targetAddress: "0x20000015" }
            });
            const elem1 = await new RuntimeObjectReader(makeItem("root.arrPtr[1]"), read).sample();
            assert.strictEqual(elem1.value, 20);
            const byteDeref = await new RuntimeObjectReader(makeItem("root.bytePtr.value"), read).sample();
            assert.strictEqual(byteDeref.value, 65);
            assert.strictEqual(byteDeref.stringPreview, undefined, "uint8_t* must not produce stringPreview");
            const flagField = await new RuntimeObjectReader(makeItem("root.structPtr->flag"), read).sample();
            assert.strictEqual(flagField.value, 65);
            assert.strictEqual(
                flagField.stringPreview,
                undefined,
                "p->flag struct field must not produce stringPreview"
            );
            const tailBitfield = await new RuntimeObjectReader(makeItem("root.structPtr->bf"), read).sample();
            assert.strictEqual(tailBitfield.value, 0x5a, "bitfield at RAM end must read only its minimal byte width");
        }
    );

    console.log("On-demand pointer dereference paths, validation, reads and string previews passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
