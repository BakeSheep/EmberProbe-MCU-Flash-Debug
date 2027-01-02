"use strict";

// watch.add must persist raw ELF identities. normalizeWatchList only resolves raw names,
// so an Agent asking for a C++ static by its display name (`ep7` for `_ZL3ep7`) used to
// get `added: ["ep7"]` while nothing was saved.
const assert = require("assert");
const { assertColumn, rejectsCode, throwsCode } = require("./helpers/assertions");
const zlib = require("zlib");
const fixtures = require("./fixtures/runtime-layouts.json");
const dwarf = require("../src/dwarf");
const elf = require("../src/elfSymbols");
const { ElfService } = require("../src/services/elfService");
const { normalizeWatchList } = require("../src/validation");
const { loadProvider } = require("./helpers/load-provider");
const { listSymbols } = require("../src/services/agentSymbolList");
const { scenario } = require("./helpers/scenario");
const { createAgentRoutes } = require("../src/services/agentRoutes");

const endpointLayout = {
    kind: "struct",
    typeName: "Endpoint",
    byteSize: 4,
    members: [
        { name: "port", offset: 0, byteSize: 2, watchType: "u16", typeName: "unsigned short" },
        { name: "pin", offset: 2, byteSize: 1, watchType: "u8", typeName: "unsigned char" }
    ]
};
const staticSymbols = [
    {
        name: "_ZL3ep7",
        displayName: "ep7",
        address: 0x20000100,
        size: 4,
        isComposite: true,
        compositeLayout: endpointLayout
    },
    {
        name: "_ZL6s_anon",
        displayName: "s_anon",
        address: 0x20000104,
        size: 4,
        isComposite: true,
        compositeLayout: endpointLayout
    },
    { name: "_ZN3app6objectE", displayName: "app::object", address: 0x20000108, size: 4, watchType: "u32" },
    { name: "_ZL7counter", displayName: "counter", address: 0x2000010c, size: 4, watchType: "u32" },
    { name: "plain", address: 0x20000110, size: 2, watchType: "u16" }
];

// Persist the way the host does: normalize against the ELF, then keep identities only.
function provider(symbols) {
    const host = Object.create(loadProvider().prototype);
    const stored = new Map();
    host.readElfSymbols = () => ({ symbols });
    host._elfView.prepareLayouts = async () => {};
    host._focusedLivePanel = () => null;
    host._scalarWatchList = (key) => normalizeWatchList(stored.get(key) || [], symbols);
    host._saveWatchList = async (key, items) => {
        stored.set(
            key,
            normalizeWatchList(items, symbols).map(({ name, type }) => ({ name, type }))
        );
    };
    return { host, stored };
}

(async () => {
    await scenario("Explicit panel IDs target hidden charts and never fall back to the focused chart", async () => {
        const { host, stored } = provider(staticSymbols);
        const focused = { panelId: 1, watchKey: "first", ready: true, panel: { title: "Waveform #1", visible: true } };
        const hidden = { panelId: 2, watchKey: "second", ready: true, panel: { title: "Waveform #2", visible: false } };
        host._livePanels = new Map([
            [1, focused],
            [2, hidden]
        ]);
        host._focusedLivePanel = () => focused;
        host._samplingArchive = { status: () => ({ rows: 0, variables: [] }) };
        const routes = createAgentRoutes(host);
        assert.deepStrictEqual((await routes["workspace.status"]({ sections: ["charts"] })).charts.panels, {
            focusedPanelId: 1,
            panels: [
                { panelId: 1, title: "Waveform #1", visible: true, ready: true },
                { panelId: 2, title: "Waveform #2", visible: false, ready: true }
            ]
        });
        await routes["watch.add"]({ variables: ["plain"], destination: "chart", panelId: 2 });
        assert.deepStrictEqual(
            (await routes["workspace.status"]({ sections: ["watch"], panelId: 2 })).watch.chart.variables,
            [{ name: "plain", type: "u16" }]
        );
        assert.deepStrictEqual((await routes["workspace.status"]({ sections: ["watch"] })).watch.chart, {
            panelId: 1,
            variables: []
        });
        await rejectsCode(
            routes["watch.add"]({ variables: ["plain"], destination: "both", panelId: 3 }),
            "LIVE_PANEL_NOT_OPEN"
        );
        await rejectsCode(routes["watch.remove"]({ variables: ["plain"], panelId: 2 }), "INVALID_PARAMS");
        await routes["watch.remove"]({ variables: ["plain"], destination: "chart", panelId: 2 });
        assert.deepStrictEqual(stored.get("second"), []);
        assert.strictEqual(stored.size, 1);

        host._elfView.prepareLayouts = async () => {
            hidden.disposed = true;
            host._livePanels.set(2, { ...hidden, disposed: false, watchKey: "replacement" });
        };
        await rejectsCode(
            routes["watch.add"]({ variables: ["plain"], destination: "chart", panelId: 2 }),
            "LIVE_PANEL_NOT_OPEN"
        );
        assert.strictEqual(stored.has("replacement"), false);
    });
    {
        const { host, stored } = provider(staticSymbols);
        const result = await host._agentOps.addWatch({
            variables: ["ep7", "s_anon", "app::object", "counter", "plain", "ep7.port"],
            types: { counter: "i32" },
            destination: "both"
        });
        const raw = ["_ZL3ep7", "_ZL6s_anon", "_ZN3app6objectE", "_ZL7counter", "plain", "_ZL3ep7.port"];
        assert.deepStrictEqual(result.resolvedNames, {
            ep7: "_ZL3ep7",
            s_anon: "_ZL6s_anon",
            "app::object": "_ZN3app6objectE",
            counter: "_ZL7counter"
        });
        for (const target of ["sidebar", "chart"]) {
            assert.deepStrictEqual(result[target], { added: raw, alreadyPresent: [] }, target);
        }
        for (const list of stored.values()) {
            assertColumn(list, "name", raw, "every display-name request is saved under its raw ELF name");
            // `params.types` stays keyed by the requested name.
            assert.strictEqual(list.find((item) => item.name === "_ZL7counter").type, "i32");
        }
        // A reload re-normalizes stored identities; display names come back from the ELF.
        const reloaded = normalizeWatchList([...stored.values()][0], staticSymbols);
        assert.deepStrictEqual(
            reloaded.map((item) => item.displayName || item.name),
            ["ep7", "s_anon", "app::object", "counter", "plain", "ep7.port"]
        );

        // Display-name and raw-name requests share one identity.
        const again = await host._agentOps.addWatch({ variables: ["_ZL3ep7", "app::object"], destination: "sidebar" });
        assert.deepStrictEqual(again, {
            resolvedNames: { "app::object": "_ZN3app6objectE" },
            sidebar: { added: [], alreadyPresent: ["_ZL3ep7", "_ZN3app6objectE"] }
        });
    }

    // watch.list reports stored raw names with display names; watch.remove accepts either, and a composite
    // name removes its members.
    {
        const { host } = provider(staticSymbols);
        await host._agentOps.addWatch({ variables: ["ep7.port", "ep7.pin", "counter", "plain"], destination: "both" });
        const listed = host._agentOps.listWatch();
        assert.strictEqual(listed.chart.panelId, null, "without an open panel the default chart list is reported");
        assert.deepStrictEqual(listed.sidebar, [
            { name: "_ZL3ep7.port", displayName: "ep7.port", type: "u16" },
            { name: "_ZL3ep7.pin", displayName: "ep7.pin", type: "u8" },
            { name: "_ZL7counter", displayName: "counter", type: "u32" },
            { name: "plain", type: "u16" }
        ]);
        assert.deepStrictEqual(listed.chart.variables, listed.sidebar);
        const removed = await host._agentOps.removeWatch({ variables: ["ep7", "_ZL7counter", "missing"] });
        assert.deepStrictEqual(removed, {
            sidebar: { removed: ["_ZL3ep7.port", "_ZL3ep7.pin", "_ZL7counter"], notFound: ["missing"] }
        });
        assertColumn(host._agentOps.listWatch().sidebar, "name", ["plain"]);
        assert.strictEqual(host._agentOps.listWatch().chart.variables.length, 4, "the chart list is untouched");
        assert.deepStrictEqual(
            (await host._agentOps.removeWatch({ variables: ["plain"], destination: "both" })).chart,
            {
                removed: ["plain"],
                notFound: []
            }
        );
        // A prefix must end at a member boundary: removing "plai" never removes "plain".
        assert.deepStrictEqual(
            (await host._agentOps.removeWatch({ variables: ["plai"], destination: "chart" })).chart,
            {
                removed: [],
                notFound: ["plai"]
            }
        );
        await rejectsCode(host._agentOps.removeWatch({ variables: [] }), "NO_VARIABLES");
        await rejectsCode(
            host._agentOps.removeWatch({ variables: ["x"], destination: "panel" }),
            "INVALID_DESTINATION"
        );
    }

    // variables.list pages the same symbol table variables.read resolves names against.
    {
        const page = listSymbols({ elf: { path: "app.elf" }, symbols: staticSymbols }, { query: "EP", count: 1 });
        assert.deepStrictEqual(page, {
            elf: { path: "app.elf" },
            query: "EP",
            total: 1,
            start: 0,
            count: 1,
            symbols: [
                {
                    name: "_ZL3ep7",
                    displayName: "ep7",
                    sourceFile: "",
                    address: "0x20000100",
                    size: 4,
                    type: "",
                    composite: true
                }
            ]
        });
        const all = listSymbols({ symbols: staticSymbols }, { start: 1, count: 2 });
        assert.deepStrictEqual(
            [all.total, all.nextStart, all.symbols.map((item) => item.name)],
            [5, 3, ["_ZL6s_anon", "_ZN3app6objectE"]]
        );
        assert.strictEqual(listSymbols({ symbols: staticSymbols }, { start: 4 }).nextStart, undefined);
        for (const params of [{ query: 1 }, { query: "x".repeat(257) }, { count: 0 }, { count: 201 }, { start: -1 }])
            throwsCode(() => listSymbols({ symbols: staticSymbols }, params), "INVALID_PARAMS");
    }

    // Semantic runtime roots (STL) take the same raw identity, including member paths.
    for (const [version, compressed] of Object.entries(fixtures)) {
        const buffer = zlib.inflateSync(Buffer.from(compressed, "base64"));
        const parsed = dwarf.parseDwarf(buffer, { runtime: true });
        const result = elf.parseElfSymbols(buffer);
        new ElfService({ elfSymbols: elf, t: (key) => key })._enrich(
            result,
            parsed.types,
            parsed.layouts,
            parsed.displayNames
        );
        const text = result.symbols.find((symbol) => symbol.displayName === "text");
        assert.ok(text && text.name !== "text" && text.runtimeLayout, `DWARF ${version}: mangled std::string`);
        const { host, stored } = provider(result.symbols);
        const added = await host._agentOps.addWatch({ variables: ["text"], destination: "sidebar" });
        assert.deepStrictEqual(added.sidebar.added, [text.name], `DWARF ${version}`);
        assert.deepStrictEqual(added.resolvedNames, { text: text.name });
        const saved = normalizeWatchList([...stored.values()][0], result.symbols);
        assert.strictEqual(saved.length, 1, `DWARF ${version}: runtime root persisted`);
        assert.ok(saved[0].runtimeLayout);
        assert.strictEqual(saved[0].displayName, "text");
    }
    console.log("agent-watch-identity: ok");
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
