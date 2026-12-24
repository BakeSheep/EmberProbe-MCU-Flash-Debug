"use strict";

const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const { render } = require("./helpers/render-webview");
const { getModernWebviewContent } = require("../src/modernView");
const { getLiveWatchContent } = require("../src/liveWatchView");

function clock(view) {
    let now = 10000;
    let nextId = 0;
    const timers = new Map();
    view.window.Date.now = () => now;
    view.window.performance.now = () => now;
    view.window.setTimeout = (callback, delay) => {
        const id = ++nextId;
        timers.set(id, { callback, deadline: now + delay });
        return id;
    };
    view.window.clearTimeout = (id) => timers.delete(id);
    return (elapsed) => {
        now += elapsed;
        for (const [id, timer] of timers) {
            if (timer.deadline > now) continue;
            timers.delete(id);
            timer.callback();
        }
    };
}

const runtimeItem = {
    name: "values",
    address: 0x20000000,
    size: 12,
    isComposite: true,
    compositeLayout: { kind: "class", typeName: "std::vector<int>", members: [] },
    runtimeLayout: { root: 0, types: [] }
};
const scalarItem = { name: "tick", address: 0x20000020, size: 4, type: "u32" };
const element = (value, index = 0, address = 0x20000100 + index * 4) => ({
    kind: "scalar",
    name: "value",
    index,
    type: "i32",
    address,
    value
});
const array = (...elements) => ({ kind: "array", elements });
const sample = (tree) => ({ type: "liveCompositeSample", samples: [{ name: "values", tree }] });

for (const [label, html, listType, scalarType, selector] of [
    ["sidebar", getModernWebviewContent({}, "en"), "sidebarWatchList", "liveSample", ".sb-mval"],
    ["chart", getLiveWatchContent({}, "en"), "watchList", "chartValues", ".member-value"]
]) {
    const view = render(html);
    const advance = clock(view);
    try {
        view.send({ type: listType, items: [runtimeItem, scalarItem] });
        view.send(sample(array(element(42))));
        assert.strictEqual(view.document.querySelector(selector), null, "folded runtime card has no member rows");
        view.document.querySelector(".sb-comp-head, .comp-head").click();
        const cell = view.document.querySelector(selector);
        assert.strictEqual(cell.textContent, "42", `${label}: first runtime sample is populated immediately`);
        const button = view.document.querySelector(".member-row .curve-toggle");
        button?.focus();

        // The host delivers scalars first, then composites; neither may blank valid rows.
        advance(25);
        view.send({ type: scalarType, samples: [{ name: "tick", value: 7, t: 10025 }] });
        view.send(sample(array(element(43))));
        assert.strictEqual(view.document.querySelector(selector), cell, `${label}: values reuse existing rows`);
        assert.strictEqual(cell.textContent, "42", `${label}: a throttled sample keeps the last displayed value`);
        if (button) assert.strictEqual(view.document.activeElement, button, "sampling retains member button focus");
        advance(75);
        assert.strictEqual(cell.textContent, "43", `${label}: the scheduled refresh uses the latest value`);

        view.send(sample(array(element(44))));
        view.send(sample(array(element(45))));
        assert.strictEqual(cell.textContent, "43");
        advance(100);
        assert.strictEqual(cell.textContent, "45", `${label}: repeated samples coalesce without blanking`);

        view.send(sample(array(element(46), element(47, 1))));
        const grown = [...view.document.querySelectorAll(selector)];
        assert.deepStrictEqual(
            grown.map((node) => node.textContent),
            ["46", "47"]
        );
        view.send(sample(array(element(48))));
        assert.strictEqual(view.document.querySelectorAll(selector).length, 1);
        assert.strictEqual(view.document.querySelector(selector).textContent, "48");
        assert.strictEqual(
            view.window.eval("valueTree.cells['values[1]']"),
            undefined,
            "shrinking removes cached cells"
        );

        // Address changes must also rebuild handlers that add members to a chart.
        const beforeMove = view.document.querySelector(selector);
        view.send(sample(array(element(49, 0, 0x20000200))));
        assert.notStrictEqual(view.document.querySelector(selector), beforeMove);
        assert.strictEqual(view.document.querySelector(selector).textContent, "49");
        if (button) {
            view.document.querySelector(".member-row .curve-toggle").click();
            const saved = view.messages.findLast((message) => message.type === "saveWatch");
            assert.strictEqual(saved.items.find((item) => item.name === "values[0]").address, 0x20000200);
        }

        const wide = { ...element(null), type: "u64", valueText: "18446744073709551615" };
        view.send(sample(array(wide)));
        assert.strictEqual(view.document.querySelector(selector).textContent, wide.valueText);
        view.send(sample({ kind: "class", members: [], unavailable: "Read budget exceeded" }));
        assert.strictEqual(view.document.querySelectorAll(selector).length, 0);
        assert.ok(view.document.body.textContent.includes("Read budget exceeded"));
        assert.strictEqual(view.window.eval("valueTree.cells['values[0]']"), undefined);
        view.send(sample(array(element(50))));
        assert.strictEqual(view.document.querySelector(selector).textContent, "50", "valid samples recover directly");
        view.send(sample(array()));
        assert.strictEqual(view.document.querySelectorAll(selector).length, 0);
        view.send(sample(array(element(null))));
        assert.strictEqual(view.document.querySelector(selector).textContent, "—", "unavailable leaves stay honest");

        const staticItem = {
            ...runtimeItem,
            runtimeLayout: undefined,
            compositeLayout: {
                kind: "struct",
                members: [{ name: "count", offset: 0, byteSize: 4, watchType: "u32" }]
            }
        };
        view.send({ type: listType, items: [staticItem] });
        assert.deepStrictEqual(Object.keys(view.window.eval("valueTree.bodies")), []);
        view.send(sample({ kind: "struct", members: [{ name: "count", value: 99 }] }));
        advance(100);
        assert.strictEqual(
            view.document.querySelector(selector).textContent,
            "99",
            "static layout updates visible DOM"
        );
        view.send({ type: listType, items: [] });
        assert.deepStrictEqual(Object.keys(view.window.eval("valueTree.bodies")), []);
        view.send({ type: listType, items: [runtimeItem] });
        view.send(sample(array(element(100))));
        assert.strictEqual(view.document.querySelector(selector).textContent, "100", "re-added runtime watch updates");
        view.assertHealthy();
    } finally {
        view.close();
    }
}

const sidebar = render(getModernWebviewContent({}, "en"));
const advance = clock(sidebar);
try {
    sidebar.send({ type: "liveStatus", source: "openocd", running: true, canRead: true, canWrite: true });
    sidebar.send({ type: "sidebarWatchList", items: [scalarItem] });
    sidebar.send({ type: "sidebarWriteList", items: [{ ...scalarItem, value: 17, min: 0, max: 100 }] });
    const input = sidebar.document.querySelector(".write-input");
    for (const value of [17, null, undefined, NaN, Infinity]) {
        sidebar.send({ type: "liveSample", samples: [{ name: "tick", value }] });
        advance(100);
        assert.strictEqual(input.value, "17", "invalid samples never substitute zero for the current write value");
    }
    assert.strictEqual(sidebar.document.querySelector(".value-number").textContent, "—");
    sidebar.send({ type: "liveSample", samples: [{ name: "tick", value: 0 }] });
    advance(100);
    assert.strictEqual(input.value, "0", "a valid zero still updates the write control");
    sidebar.send({ type: "liveSample", samples: [{ name: "tick", value: 19 }] });
    advance(100);
    assert.strictEqual(input.value, "19", "successful sampling recovers after invalid values");
    input.focus();
    input.value = "23";
    sidebar.send({ type: "liveSample", samples: [{ name: "tick", value: 20 }] });
    advance(100);
    assert.strictEqual(input.value, "23", "sampling preserves an active edit");
    assert.ok(
        !sidebar.messages.some((message) => message.type === "writeVariable"),
        "display updates never write hardware"
    );
    sidebar.assertHealthy();
} finally {
    sidebar.close();
}

scenario("Render runtime members ahead of overlapping static layouts", () => {
    const runtimeItem = {
        name: "values",
        address: 0x20000000,
        size: 12,
        isComposite: true,
        typeName: "std::vector<int>",
        compositeLayout: {
            kind: "class",
            members: [{ name: "staticField", offset: 0, byteSize: 4, watchType: "u32" }]
        },
        runtimeLayout: { root: 1, types: [] }
    };
    const runtimeSample = {
        name: "values",
        tree: { members: [{ name: "value", value: 42, type: "i32" }] }
    };

    for (const { name, html, listType, nameSelector, rowSelector, valueSelector } of [
        {
            name: "sidebar",
            html: getModernWebviewContent({}, "en"),
            listType: "sidebarWatchList",
            nameSelector: ".sb-mname",
            rowSelector: null,
            valueSelector: ".sb-mval"
        },
        {
            name: "live watch",
            html: getLiveWatchContent({ panelId: 1 }, "en"),
            listType: "watchList",
            nameSelector: ".member-name",
            rowSelector: ".member-row",
            valueSelector: ".member-value"
        }
    ]) {
        const view = render(html);
        try {
            view.send({ type: listType, items: [runtimeItem] });
            view.send({ type: "liveCompositeSample", samples: [runtimeSample] });
            view.document.querySelector(".sb-comp-head, .comp-head").click();
            const cell = view.document.querySelector(`${nameSelector}[title="values.value"]`);
            assert.ok(cell, `${name} should render runtime members when a static layout is also present`);
            const row = rowSelector ? cell.closest(rowSelector) : cell.parentElement;
            assert.strictEqual(row.querySelector(valueSelector).textContent, "42", `${name}: runtime value`);
            assert.strictEqual(
                view.document.querySelector(`${nameSelector}[title="values.staticField"]`),
                null,
                `${name}: overlapping static member`
            );
            view.assertHealthy();
        } finally {
            view.close();
        }
    }
});

scenario("runtime base classes stay flat on both pages", () => {
    // Runtime trees carry no isBase flag, so the @baseN member name is what keeps a base class inline.
    const item = { name: "obj", isComposite: true, runtimeLayout: { root: 0, types: [] } };
    const tree = {
        kind: "class",
        typeName: "Derived",
        members: [
            {
                name: "@base0",
                kind: "class",
                typeName: "Base",
                members: [{ name: "x", kind: "scalar", type: "i32", value: 1 }]
            },
            { name: "y", kind: "scalar", type: "i32", value: 2 }
        ]
    };
    for (const sidebar of [true, false]) {
        const view = render(sidebar ? getModernWebviewContent({}, "en") : getLiveWatchContent({ panelId: 1 }, "en"));
        try {
            view.send({ type: sidebar ? "sidebarWatchList" : "watchList", items: [item] });
            view.send({ type: "liveCompositeSample", samples: [{ name: "obj", tree }] });
            view.document.querySelector(".sb-comp-head, .comp-head").click();
            const heads = [...view.document.querySelectorAll(sidebar ? ".sb-comp-name" : ".comp-name")];
            assert.deepStrictEqual(
                heads.map((head) => head.textContent),
                ["obj"]
            );
            const names = [...view.document.querySelectorAll(sidebar ? ".sb-mname" : ".member-name")];
            assert.deepStrictEqual(
                names.map((cell) => cell.textContent),
                ["x", "y"]
            );
            view.assertHealthy();
        } finally {
            view.close();
        }
    }
});

scenario("collapsed runtime nodes share one expand notice on both pages", () => {
    const collapsedNote = "Sampling starts when expanded";
    const item = { name: "obj", isComposite: true, runtimeLayout: { root: 0, types: [] } };
    const tree = {
        kind: "class",
        typeName: "Holder",
        members: [
            { name: "inner", kind: "class", typeName: "Inner", members: [], collapsed: true },
            { name: "items", kind: "array", typeName: "int[4]", totalElements: 4, elements: [], collapsed: true },
            { name: "ptr", kind: "pointer", isPointer: true, type: "u32", value: 0x20000100, collapsed: true }
        ]
    };
    for (const sidebar of [true, false]) {
        const view = render(sidebar ? getModernWebviewContent({}, "en") : getLiveWatchContent({ panelId: 1 }, "en"));
        try {
            view.send({ type: sidebar ? "sidebarWatchList" : "watchList", items: [item] });
            view.send({ type: "liveCompositeSample", samples: [{ name: "obj", tree }] });
            view.document.querySelector(".sb-comp-head, .comp-head").click();
            const notes = [...view.document.querySelectorAll(sidebar ? ".sb-note" : ".comp-note")].filter(
                (note) => note.textContent === collapsedNote
            );
            assert.strictEqual(notes.length, 1, `${sidebar ? "sidebar" : "chart"}: collapsed nodes share one notice`);
            assert.strictEqual(
                view.document.querySelectorAll(".pointer-row").length,
                1,
                "the closed pointer keeps its row"
            );
            view.assertHealthy();
        } finally {
            view.close();
        }
    }
});

console.log("Runtime sampling refresh, layout changes, focus retention and invalid write values passed");
