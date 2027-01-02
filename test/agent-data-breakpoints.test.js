"use strict";

const assert = require("assert");
const { assertColumn, rejectsCode } = require("./helpers/assertions");
const { AgentDataBreakpoints } = require("../src/services/agentDataBreakpoints");
const { SidebarDataBreakpoints } = require("../src/services/sidebarDataBreakpoints");
const { scenario } = require("./helpers/scenario");

// An adapter stand-in for the sidebar watchpoint group: info resolves storage, add/remove/enable change rows and
// answer with the snapshot, and every mutating request must carry the current generation.
function fixture() {
    const calls = [];
    const session = {
        id: "one",
        type: "emberprobe",
        generation: "[1,1]",
        entries: [],
        nextId: 1,
        fail: null,
        async customRequest(command, args) {
            assert.strictEqual(command, "emberprobe.sidebarDataBreakpoints");
            calls.push(args);
            if (session.hook) await session.hook(args);
            if (session.fail) throw new Error(session.fail);
            const snapshot = () => ({
                generation: session.generation,
                entries: session.entries.map((e) => ({ ...e }))
            });
            if (args.action === "list") return snapshot();
            if (args.action === "info")
                return args.name === "unaligned"
                    ? { ...snapshot(), info: { dataId: null, description: "size or alignment unsupported" } }
                    : {
                          ...snapshot(),
                          info: { dataId: `storage:${args.name}`, description: `${args.name} @ 0x20000000` }
                      };
            if (args.action === "removeNames") {
                session.entries = session.entries.filter((e) => !args.names.includes(e.name));
                return snapshot();
            }
            assert.strictEqual(args.generation, session.generation, "mutations carry the current generation");
            if (args.action === "add")
                session.entries.push({
                    id: String(session.nextId++),
                    name: args.watchName ?? args.name,
                    expression: args.name,
                    dataId: args.dataId,
                    accessType: args.accessType,
                    condition: args.condition,
                    enabled: true,
                    verified: true,
                    identity: "x",
                    description: args.description
                });
            else if (args.action === "remove") session.entries = session.entries.filter((e) => e.id !== args.id);
            else if (args.action === "enable") {
                const entry = session.entries.find((e) => e.id === args.id);
                entry.enabled = args.enabled;
                entry.verified = args.enabled;
            }
            return snapshot();
        }
    };
    const bridge = {
        activeSession: session,
        paused: true,
        stopEpoch: 1,
        inspectionEpoch: 1,
        transitionKind: "",
        replBusy: false,
        conflict: false,
        assertUniqueSession() {
            if (!this.activeSession) throw Object.assign(new Error("none"), { code: "DEBUG_SESSION_NOT_ACTIVE" });
            return this.activeSession;
        },
        assertPausedAccess() {
            this.assertUniqueSession();
            if (!this.paused) throw Object.assign(new Error("running"), { code: "TARGET_NOT_PAUSED" });
        }
    };
    const host = {
        _t: (key) => key,
        _elfService: { generation: 1 },
        readElfSymbols: () => ({
            symbols: [
                { name: "counter", watchType: "u32", size: 4, address: 0x20000000 },
                { name: "unaligned", watchType: "u32", size: 4, address: 0x20000001 },
                { name: "large", isComposite: true, size: 24 }
            ]
        })
    };
    const group = new SidebarDataBreakpoints({ host, bridge, vscode: {} });
    return { calls, session, bridge, host, service: new AgentDataBreakpoints({ host, bridge, group }) };
}

(async () => {
    await scenario("Layout preparation cannot move a data breakpoint to another session or stop", async () => {
        for (const change of ["activeSession", "stopEpoch", "inspectionEpoch", "elf"]) {
            const { host, bridge, service, calls } = fixture();
            const gate = Promise.withResolvers(),
                started = Promise.withResolvers();
            host._elfView = {
                prepareLayouts() {
                    started.resolve();
                    return gate.promise;
                }
            };
            const pending = service.update({ action: "add", type: "data", variable: "counter" });
            await started.promise;
            if (change === "activeSession") bridge.activeSession = { ...bridge.activeSession, id: "other" };
            else if (change === "elf") host._elfService.generation++;
            else bridge[change]++;
            gate.resolve();
            await assert.rejects(pending, { code: "DEBUG_STATE_CHANGED" });
            assert.deepStrictEqual(calls, []);
        }
    });
    await scenario("an added data breakpoint resolves storage first and is listed in the shared group", async () => {
        const { calls, service } = fixture();
        const added = await service.update({
            type: "data",
            action: "add",
            variable: "counter",
            access: "readWrite",
            condition: "counter > 3"
        });
        assertColumn(calls, "action", ["info", "add"]);
        assert.strictEqual(calls[1].dataId, "storage:counter");
        assert.deepStrictEqual(added.entries, [
            {
                id: "1",
                variable: "counter",
                access: "readWrite",
                condition: "counter > 3",
                enabled: true,
                verified: true,
                storage: "counter @ 0x20000000"
            }
        ]);
        const listed = await service.list();
        assert.strictEqual(listed.available, true);
        assert.deepStrictEqual(listed.entries, added.entries);
        // The default access is write.
        await service.update({ type: "data", action: "add", variable: "counter" });
        assert.strictEqual(calls.at(-1).accessType, "write");
    });

    await scenario("existing data breakpoints are selected by id or by variable and access", async () => {
        const { service } = fixture();
        await service.update({ type: "data", action: "add", variable: "counter", access: "write" });
        await service.update({ type: "data", action: "add", variable: "counter", access: "read" });
        await assert.rejects(service.update({ type: "data", action: "disable", variable: "counter" }), (error) => {
            assert.strictEqual(error.code, "INVALID_PARAMS");
            assert.deepStrictEqual(error.details.ids, ["1", "2"]);
            return true;
        });
        const disabled = await service.update({ type: "data", action: "disable", variable: "counter", access: "read" });
        assert.strictEqual(disabled.entries.find((entry) => entry.id === "2").enabled, false);
        const enabled = await service.update({ type: "data", action: "enable", id: "2" });
        assert.strictEqual(enabled.entries.find((entry) => entry.id === "2").enabled, true);
        const removed = await service.update({ type: "data", action: "remove", id: "1" });
        assertColumn(removed.entries, "id", ["2"]);
        await rejectsCode(service.update({ type: "data", action: "remove", id: "9" }), "BREAKPOINT_NOT_FOUND");
    });

    await scenario("data breakpoint parameters and variables are validated before reaching the adapter", async () => {
        const { calls, service } = fixture();
        for (const params of [
            null,
            [],
            { type: "data", action: "toggle", variable: "counter" },
            { type: "data", action: "add" },
            { type: "data", action: "add", variable: "counter", access: "execute" },
            { type: "data", action: "add", variable: "counter", hitCondition: "2" },
            { type: "data", action: "add", variable: "counter\n" },
            { type: "data", action: "remove" },
            { type: "data", action: "remove", id: "1", condition: "x" }
        ])
            await assert.rejects(service.update(params), (error) =>
                ["INVALID_PARAMS", "INVALID_BREAKPOINT_ACTION"].includes(error.code)
            );
        await rejectsCode(
            service.update({ type: "data", action: "add", variable: "large" }),
            "DATA_BREAKPOINT_UNSUPPORTED"
        );
        await rejectsCode(
            service.update({ type: "data", action: "add", variable: "missing" }),
            "DATA_BREAKPOINT_UNSUPPORTED"
        );
        assert.deepStrictEqual(calls, []);
        await assert.rejects(service.update({ type: "data", action: "add", variable: "unaligned" }), (error) => {
            assert.strictEqual(error.code, "DATA_BREAKPOINT_UNAVAILABLE");
            assert.match(error.message, /alignment/);
            return true;
        });
    });

    await scenario("changes need a paused built-in session and stop when the debugger state moves", async () => {
        const { bridge, session, service } = fixture();
        bridge.paused = false;
        await rejectsCode(service.update({ type: "data", action: "add", variable: "counter" }), "TARGET_NOT_PAUSED");
        bridge.paused = true;
        session.type = "cortex-debug";
        await rejectsCode(
            service.update({ type: "data", action: "add", variable: "counter" }),
            "DATA_BREAKPOINT_SESSION_UNSUPPORTED"
        );
        assert.deepStrictEqual(await service.list(), { available: false, paused: false, entries: [] });
        session.type = "emberprobe";
        // A resume between resolving storage and arming it must not arm a stale watchpoint.
        session.hook = (args) => {
            if (args.action === "info") bridge.stopEpoch++;
        };
        await rejectsCode(service.update({ type: "data", action: "add", variable: "counter" }), "DEBUG_STATE_CHANGED");
        assert.deepStrictEqual(session.entries, []);
        session.hook = null;
        session.fail = "no free hardware watchpoint";
        await assert.rejects(service.update({ type: "data", action: "add", variable: "counter" }), (error) => {
            assert.strictEqual(error.code, "DATA_BREAKPOINT_FAILED");
            assert.match(error.message, /hardware watchpoint/);
            return true;
        });
        // A failed listing does not break the breakpoint list it is part of.
        const listed = await service.list();
        assert.strictEqual(listed.available, false);
        assert.match(listed.error, /hardware watchpoint/);
        bridge.activeSession = null;
        assert.deepStrictEqual(await service.list(), { available: false, paused: false, entries: [] });
        await rejectsCode(service.update({ type: "data", action: "remove", id: "1" }), "DEBUG_SESSION_NOT_ACTIVE");
    });

    await scenario(
        "prepareLayouts loads composite leaves, resolves C++ displayName, and rolls back unverified watchpoints",
        async () => {
            const { calls, session, host, service } = fixture();
            const prepared = [];
            let layoutsLoaded = false;
            host._elfView = {
                async prepareLayouts(names) {
                    prepared.push(...names);
                    layoutsLoaded = true;
                }
            };
            host.readElfSymbols = () => ({
                symbols: [
                    {
                        name: "_ZN3lab11g_shapeAreaE",
                        displayName: "lab::g_shapeArea",
                        watchType: "f32",
                        size: 4,
                        address: 0x20000010
                    },
                    {
                        name: "g_labStatus",
                        isComposite: true,
                        size: 8,
                        address: 0x20000020,
                        ...(layoutsLoaded
                            ? {
                                  compositeLayout: {
                                      kind: "struct",
                                      byteSize: 8,
                                      members: [{ name: "updates", offset: 0, byteSize: 4, watchType: "u32" }]
                                  }
                              }
                            : {})
                    }
                ]
            });
            const addedCpp = await service.update({ type: "data", action: "add", variable: "lab::g_shapeArea" });
            assert.strictEqual(addedCpp.entries[0].variable, "lab::g_shapeArea");
            assert.strictEqual(session.entries[0].name, "_ZN3lab11g_shapeAreaE");
            const disabled = await service.update({ type: "data", action: "disable", variable: "lab::g_shapeArea" });
            assert.strictEqual(disabled.entries[0].enabled, false);
            host._watchLists = { read: () => [{ name: "_ZN3lab11g_shapeAreaE" }] };
            await service.group.pruneWatchList([]);
            assert.strictEqual(session.entries.length, 0);
            const addedLeaf = await service.update({ type: "data", action: "add", variable: "g_labStatus.updates" });
            assert(prepared.includes("g_labStatus.updates"));
            assert(addedLeaf.entries.some((e) => e.variable === "g_labStatus.updates"));

            // If hardware watchpoint slots are exhausted (verified: false), rollback and reject.
            const origReq = session.customRequest.bind(session);
            session.customRequest = async (cmd, args) => {
                const res = await origReq(cmd, args);
                if (args.action === "add") {
                    const last = session.entries.at(-1);
                    if (last) {
                        last.verified = false;
                        last.message = "No free DWT comparator";
                    }
                    return { generation: session.generation, entries: session.entries.map((e) => ({ ...e })) };
                }
                return res;
            };
            const countBefore = session.entries.length;
            await rejectsCode(
                service.update({ type: "data", action: "add", variable: "lab::g_shapeArea", access: "read" }),
                "DATA_BREAKPOINT_FAILED"
            );
            assert.strictEqual(session.entries.length, countBefore, "failed unverified watchpoint was rolled back");
            assert(calls.some((c) => c.action === "remove"));
        }
    );

    console.log("Agent data breakpoint tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
