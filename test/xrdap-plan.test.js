"use strict";

const assert = require("assert");
const { assertFields, throwsCode } = require("./helpers/assertions");
const { scenario } = require("./helpers/scenario");
const { loadModule } = require("./helpers/load-module");
const { compileXrDapPlan } = require("../src/xrdapPlan");

const { prepareXrDapConnection, selectXrDapSessionConfig } = loadModule("src/xrdapControllerHelper.js", {
    "./xrdapNative": { getXrDapNative: () => ({ available: true }) }
});
const { ProbeConnectionService } = require("../src/services/probeConnectionService");
const { writeConnectionIdentity } = require("../src/writeAuthorization");
const { resolveProbeConnection, canRememberWrite } = require("../src/hardware/probeConnection");

scenario("compileXrDapPlan rejects unsupported sizes, alignment and ranges", () => {
    assert.deepStrictEqual(compileXrDapPlan({}), { supported: false, reason: "empty_plan" });
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "s", address: 0x20000000, size: 0, isComposite: true }] }).reason,
        "unsupported_size"
    );
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "d", address: 0x20000000, size: 16 }] }).reason,
        "unsupported_size"
    );
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "d2", address: 0x20000002, size: 8 }] }).reason,
        "unaligned_address"
    );
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "d3", address: 0xfffffffc, size: 8 }] }).reason,
        "invalid_address"
    );
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "u", address: 0x20000002, size: 4 }] }).reason,
        "unaligned_address"
    );
    assert.strictEqual(
        compileXrDapPlan({
            graphItems: [{ name: "periph", address: 0x40000000, size: 4 }],
            ramSectionRanges: [{ start: 0x20000000, end: 0x20010000 }]
        }).reason,
        "outside_ram_sections"
    );
});

scenario("selectXrDapSessionConfig supplies settingsIdentity and writeConnectionIdentity", async () => {
    await scenario("Reuse a bundled AP only until the target script changes", async () => {
        let stamp = 1,
            queries = 0;
        const launch = { executable: "/bin/openocd", probePath: "/probe.cfg", targetPath: "/target.cfg" };
        const helper = loadModule("src/xrdapControllerHelper.js", {
            "./xrdapNative": { getXrDapNative: () => ({ available: true }) },
            "./openocdScripts": { resolveOpenOcdLaunch: () => launch, buildOpenOcdConfigArgs: () => [] },
            fs: { statSync: (file) => ({ mtimeMs: file === launch.targetPath ? stamp : 1, ctimeMs: 1, size: 42 }) }
        });
        const run = async () => ({ exitCode: 0, openocdTail: ["EP_XRDAP_AP=" + ++queries] });
        const connection = {
            probe: "cmsis-dap.cfg",
            target: "t.cfg",
            transport: "swd",
            selectionIdentity: { kind: "usb", serial: "XRobot-XRDAP-packaged" }
        };
        const ap = async () => (await helper.prepareXrDapConnection(connection, null, run)).xrdapMemoryAp;
        assert.equal(await ap(), 1);
        assert.equal(await ap(), 1);
        stamp++;
        assert.equal(await ap(), 2);
        assert.equal(queries, 2);
    });

    let connCfg = {
        probe: "interface/cmsis-dap.cfg",
        target: "target/stm32h7x.cfg",
        transport: "auto",
        probeSerial: "XRobot-XRDAP-AABBCCDDEEFF",
        adapterSpeedKhz: 4000,
        samplingAdapterSpeedKhz: 12000,
        cmsisDapQuirk: "auto"
    };
    const pcs = new ProbeConnectionService({
        getConfig: () => connCfg,
        prepareConnection: async (request) => resolveProbeConnection(request),
        getSuccessfulConnection: () => ({})
    });
    try {
        const cfg = {
            get: (key, fallback) => (key in connCfg ? connCfg[key] : fallback)
        };
        const controller = {
            frequencyHz: 1000,
            unlimitedEnabled: () => false,
            consumerTypes: () => ({
                graphs: new Map([["watch", new Map([["x", "u32"]])]]),
                sidebar: new Map()
            }),
            host: {
                _rtt: { requiresSharedSampling: () => false },
                _debugBridge: { hasSession: false },
                _probeConnectionService: pcs,
                readElfSymbols: () => ({ memory: { sections: [] } })
            }
        };
        const prepared = await pcs.prepare({ sampling: true });
        const connection = await prepareXrDapConnection(prepared, cfg, async (request) => {
            assert.strictEqual(request.targetCheck, null);
            assert.strictEqual(request.buildCommands()[0], "noinit");
            return { exitCode: 0, openocdTail: ["EP_XRDAP_AP=0"] };
        });
        const { config: sessionOptions } = selectXrDapSessionConfig({
            controller,
            cfg,
            connection,
            activeItems: [{ name: "x", address: 0x20000000, size: 4 }],
            intervalMs: 1
        });
        assert.ok(sessionOptions);
        assert.ok(sessionOptions.settingsIdentity);
        assert.strictEqual(sessionOptions.probeSerial, "XRobot-XRDAP-AABBCCDDEEFF");
        assert.strictEqual(sessionOptions.transport, connection.transport);
        assert.deepStrictEqual(sessionOptions.selectionIdentity, connection.selectionIdentity);
        assert.strictEqual(sessionOptions.selectionIdentity.kind, "usb");
        assert.strictEqual(sessionOptions.selectionIdentity.serial, connCfg.probeSerial);
        assert.strictEqual(sessionOptions.samplingAdapterSpeedKhz, 12000);

        const fakeSession = { options: sessionOptions };
        pcs.markConfigurationChanged([fakeSession]);
        pcs.assertCurrent(fakeSession);
        const identity = writeConnectionIdentity(fakeSession.options);
        assert.strictEqual(identity.kind, "openocd");
        assertFields(identity, { probe: "interface/cmsis-dap.cfg", target: "target/stm32h7x.cfg", memoryAp: 0 });
        assert.deepStrictEqual(writeConnectionIdentity(identity), identity);
        assert.notDeepStrictEqual(writeConnectionIdentity({ ...sessionOptions, xrdapMemoryAp: 1 }), identity);

        connCfg = { ...connCfg, probeSerial: "XRobot-XRDAP-112233445566" };
        pcs.markConfigurationChanged([fakeSession]);
        assert.throws(
            () => pcs.assertCurrent(fakeSession),
            (err) => err && err.code === "PROBE_SESSION_STALE"
        );
        connCfg = { ...connCfg, probeSerial: "", target: "target/stm32wbax.cfg" };
        const noUsb = await pcs.prepare({ sampling: true });
        throwsCode(() => writeConnectionIdentity(noUsb), "PROBE_IDENTITY_UNVERIFIED");
        const select = (connection) =>
            selectXrDapSessionConfig({
                cfg,
                controller,
                connection,
                activeItems: [{ name: "x", address: 0x20000000, size: 4 }],
                intervalMs: 1
            })?.config ?? null;
        for (const [spec, kind, endpoint] of [
            ["tcp:probe.local:3241", "tcp", "probe.local:3241"],
            ["serial:COM5", "serial", "COM5"],
            ["/dev/ttyUSB1", "serial", "/dev/ttyUSB1"]
        ]) {
            connCfg["xrdap.spec"] = spec;
            const resolved = await prepareXrDapConnection(noUsb, cfg, async (request) => {
                assert.strictEqual(request.targetCheck, null, "offline AP lookup must never insert init");
                return { exitCode: 0, openocdTail: ["EP_XRDAP_AP=1"] };
            });
            const options = select(resolved);
            assert.strictEqual(options.xrdapMemoryAp, 1);
            const id = writeConnectionIdentity(options);
            assertFields(id.selectionIdentity, { kind, endpoint });
            assert.strictEqual(canRememberWrite(options), kind === "tcp");
            if (kind === "serial") assert.notDeepStrictEqual(writeConnectionIdentity(select(resolved)), id);
            pcs.assertCurrent({ options });
            connCfg["xrdap.spec"] = "tcp:other.local:3241";
            throwsCode(() => pcs.assertCurrent({ options }), "PROBE_SESSION_STALE");
        }
        for (const [exitCode, marker] of [
            [0, ""],
            [0, "EP_XRDAP_AP=256"],
            [1, "EP_XRDAP_AP=1"]
        ]) {
            const unresolved = await prepareXrDapConnection(noUsb, cfg, async () => ({
                exitCode,
                openocdTail: [marker]
            }));
            assert.strictEqual(select(unresolved), null);
        }
    } finally {
        pcs.dispose();
    }
}).then(() => console.log("XRDAP plan tests passed"));

scenario("XR-DAP streams validated fixed-offset graph scalars without changing sidebar resolution", () => {
    const address = 0x20000000;
    const member = {
        name: "reading.value",
        type: "u32",
        address,
        size: 16,
        runtimeRanges: [{ start: address, end: address + 16 }],
        runtimeSegments: [{ kind: "member", name: "value" }],
        runtimeLayout: {
            root: 0,
            types: [
                { kind: "struct", byteSize: 16, fields: [{ name: "value", offset: 8, type: 1 }] },
                { kind: "scalar", byteSize: 4, watchType: "u32" }
            ]
        }
    };
    const compile = (item, sidebarItems = []) => compileXrDapPlan({ graphItems: [item], sidebarItems, memoryAp: 0 });
    const graph = compile(member);
    assert.equal(graph.supported, true);
    assert.deepEqual(graph.hostItems, []);
    assert.equal(graph.items.length, 1);
    assert.equal(graph.items[0].addr, address + 8);
    assert.equal(graph.items[0].size, 4);
    assert.deepEqual(compile(member, [member]).hostItems, [member]);
    for (const item of [
        { ...member, runtimeRanges: [{ start: address, end: address + 12 }] },
        { ...member, runtimeSegments: [{ kind: "dereference" }] },
        { ...member, runtimeSeparateRead: true },
        { ...member, runtimeReferencePath: true }
    ]) {
        const fallback = compile(item);
        assert.equal(fallback.supported, true);
        assert.equal(fallback.items.length, 0);
        assert.deepEqual(fallback.hostItems, [item]);
    }
});
