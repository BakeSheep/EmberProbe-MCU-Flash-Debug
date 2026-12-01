"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { loadModule } = require("./helpers/load-module");
const { compileXrDapPlan, isXrDapProbeCandidate } = require("../src/xrdapPlan");
const { selectXrDapSessionConfig, canKeepXrDapSession, canUpgradeToXrDapSession } = loadModule(
    "src/xrdapControllerHelper.js",
    {
        "./xrdapNative": { getXrDapNative: () => ({ available: true }) }
    }
);

scenario("compileXrDapPlan accepts aligned 1/2/4/8B static scalars and computes periodUs", () => {
    const plan = compileXrDapPlan({
        graphItems: [
            { name: "speed", address: 0x20000000, size: 4 },
            { name: "mode", address: 0x20000004, size: 1 },
            { name: "total64", address: 0x2000000c, size: 8 }
        ],
        sidebarItems: [
            { name: "speed", address: 0x20000000, size: 4 },
            { name: "flag", address: 0x20000006, size: 2 }
        ],
        ramSectionRanges: [{ start: 0x20000000, end: 0x20010000 }],
        frequencyHz: 1000,
        unlimited: false
    });
    assert.strictEqual(plan.supported, true);
    assert.strictEqual(plan.items.length, 4);
    assert.strictEqual(plan.periodUs, 1000);
    assert.strictEqual(plan.unlimitedActive, false);
    assert.deepStrictEqual(plan.graphNames, ["speed", "mode", "total64"]);
    assert.deepStrictEqual(plan.sidebarNames, ["speed", "flag"]);

    const unlimited = compileXrDapPlan({
        graphItems: [{ name: "speed", address: 0x20000000, size: 4 }],
        unlimited: true,
        unlimitedPeriodUs: 200
    });
    assert.strictEqual(unlimited.supported, true);
    assert.strictEqual(unlimited.periodUs, 200);
    assert.strictEqual(unlimited.unlimitedActive, true);

    const sidebarOnly = compileXrDapPlan({
        sidebarItems: [{ name: "flag", address: 0x20000006, size: 2 }],
        unlimited: true
    });
    assert.strictEqual(sidebarOnly.supported, true);
    assert.strictEqual(sidebarOnly.periodUs, 50000);
    assert.strictEqual(sidebarOnly.unlimitedActive, false);

    const hundredKhz = compileXrDapPlan({
        graphItems: [{ name: "speed", address: 0x20000000, size: 4 }],
        frequencyHz: 100000,
        unlimited: false
    });
    assert.strictEqual(hundredKhz.supported, true);
    assert.strictEqual(hundredKhz.periodUs, 10);
    const graphItems = [{ name: "speed", address: 0x20000000, size: 4 }];
    assert.strictEqual(compileXrDapPlan({ graphItems, frequencyHz: 20 }).periodUs, 50000);
    assert.strictEqual(compileXrDapPlan({ graphItems, frequencyHz: 19.9 }).reason, "frequency_too_low");
});

scenario("compileXrDapPlan rejects unsupported types, alignment, ranges, and counts", () => {
    assert.deepStrictEqual(compileXrDapPlan({}), { supported: false, reason: "empty_plan" });
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "s", address: 0x20000000, size: 12, isComposite: true }] }).reason,
        "composite_not_supported"
    );
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "p", address: 0x20000000, size: 4, runtimeLayout: {} }] }).reason,
        "runtime_object_not_supported"
    );
    assert.strictEqual(
        compileXrDapPlan({ graphItems: [{ name: "bf", address: 0x20000000, size: 4, bitSize: 3 }] }).reason,
        "bitfield_not_supported"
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
    const tooMany = Array.from({ length: 33 }, (_, i) => ({
        name: `v${i}`,
        address: 0x20000000 + i * 4,
        size: 4
    }));
    assert.strictEqual(compileXrDapPlan({ graphItems: tooMany }).reason, "too_many_items");
});

scenario("isXrDapProbeCandidate and controller routing gates", () => {
    assert.strictEqual(isXrDapProbeCandidate({ vid: "1d50", pid: "6199" }), true);
    assert.strictEqual(isXrDapProbeCandidate({ serial: "XRobot-XRDAP-AABBCCDDEEFF" }), true);
    assert.strictEqual(isXrDapProbeCandidate({ vid: "1366", pid: "0101" }), false);

    const makeController = ({ rttHolds = false, debug = false } = {}) => ({
        frequencyHz: 1000,
        unlimitedEnabled: () => false,
        session: { options: { backend: "xrdap" } },
        consumerTypes: () => ({
            graphs: new Map([["watch", new Map([["x", "u32"]])]]),
            sidebar: new Map()
        }),
        host: {
            _rtt: { requiresSharedSampling: () => rttHolds },
            _debugBridge: { hasSession: debug },
            readElfSymbols: () => ({ memory: { sections: [] } })
        }
    });

    const cfg = {
        get: (key, fallback) => {
            return fallback;
        }
    };
    const items = [{ name: "x", address: 0x20000000, size: 4 }];
    const selected = {
        id: "xr-dap",
        family: "cmsis-dap",
        vid: "1d50",
        pid: "6199",
        serial: "XRobot-XRDAP-0D75FE6232DC3DB439E339E3"
    };
    const other = { id: "other", family: "cmsis-dap", serial: "" };
    const connection = {
        probe: "cmsis-dap.cfg",
        target: "stm32h7x.cfg",
        transport: "swd",
        samplingAdapterSpeedKhz: 8000,
        targetCheck: { checkId: "target-check", expected: { uid: "0050002B3133510232363235" } },
        selectionIdentity: { kind: "usb", deviceId: selected.id, serial: selected.serial },
        inventory: { devices: [selected, other] }
    };
    const options = {
        cfg,
        connection,
        activeItems: items,
        intervalMs: 1
    };
    assert.strictEqual(selectXrDapSessionConfig({ ...options, controller: makeController({ rttHolds: true }) }), null);
    assert.strictEqual(selectXrDapSessionConfig({ ...options, controller: makeController({ debug: true }) }), null);
    const ok = selectXrDapSessionConfig({ ...options, controller: makeController() });
    assert.strictEqual(ok.backend, "xrdap");
    assert.strictEqual(ok.clockHz, 8000000);
    assert.strictEqual(ok.spec, `usb:${selected.serial}`);
    assert.strictEqual(ok.targetCheck, connection.targetCheck);
    assert.strictEqual(canKeepXrDapSession(makeController(), items), true);
    assert.strictEqual(
        canKeepXrDapSession(makeController(), [{ name: "x", address: 0x20000000, size: 16, isComposite: true }]),
        false
    );

    const fallbackController = {
        ...makeController(),
        intervalMs: 1,
        session: { options: connection },
        _vscode: { workspace: { getConfiguration: () => cfg } }
    };
    const override = { get: (key, fallback) => (key === "xrdap.spec" ? `usb:${selected.serial}` : fallback) };
    assert.strictEqual(
        selectXrDapSessionConfig({
            ...options,
            controller: fallbackController,
            cfg: override,
            connection: { ...connection, selectionIdentity: { kind: "usb", deviceId: other.id, serial: "" } }
        }),
        null
    );
    assert.strictEqual(canUpgradeToXrDapSession(fallbackController, items), true);
    assert.strictEqual(canUpgradeToXrDapSession({ ...fallbackController, frequencyHz: 1 }, items), false);
    fallbackController.session.options = { ...connection, xrdapStartFailed: true };
    assert.strictEqual(canUpgradeToXrDapSession(fallbackController, items), false);
});

console.log("XRDAP plan tests passed");
