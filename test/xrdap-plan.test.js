"use strict";

const assert = require("assert");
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
        assert.strictEqual(identity.probe, "interface/cmsis-dap.cfg");
        assert.strictEqual(identity.target, "target/stm32h7x.cfg");
        assert.strictEqual(identity.memoryAp, 0);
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
        assert.throws(() => writeConnectionIdentity(noUsb), { code: "PROBE_IDENTITY_UNVERIFIED" });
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
            assert.strictEqual(id.selectionIdentity.kind, kind);
            assert.strictEqual(id.selectionIdentity.endpoint, endpoint);
            assert.strictEqual(canRememberWrite(options), kind === "tcp");
            if (kind === "serial") assert.notDeepStrictEqual(writeConnectionIdentity(select(resolved)), id);
            pcs.assertCurrent({ options });
            connCfg["xrdap.spec"] = "tcp:other.local:3241";
            assert.throws(() => pcs.assertCurrent({ options }), { code: "PROBE_SESSION_STALE" });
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
