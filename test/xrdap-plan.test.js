"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { compileXrDapPlan, isXrDapProbeCandidate, buildXrDapSpecFromProbe } = require("../src/xrdapPlan");
const { selectXrDapSessionConfig, canKeepXrDapSession } = require("../src/xrdapControllerHelper");

scenario("compileXrDapPlan accepts aligned 1/2/4B static scalars and computes periodUs", () => {
    const plan = compileXrDapPlan({
        graphItems: [
            { name: "speed", address: 0x20000000, size: 4 },
            { name: "mode", address: 0x20000004, size: 1 }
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
    assert.strictEqual(plan.items.length, 3);
    assert.strictEqual(plan.periodUs, 1000);
    assert.strictEqual(plan.unlimitedActive, false);
    assert.deepStrictEqual(plan.graphNames, ["speed", "mode"]);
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
        compileXrDapPlan({ graphItems: [{ name: "d", address: 0x20000000, size: 8 }] }).reason,
        "unsupported_size"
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
    assert.strictEqual(
        buildXrDapSpecFromProbe({ serial: "XRobot-XRDAP-AABBCCDDEEFF" }),
        "usb:XRobot-XRDAP-AABBCCDDEEFF"
    );

    const makeController = ({ rttHolds = false, debug = false, serial = "XRobot-XRDAP-112233" } = {}) => ({
        frequencyHz: 1000,
        unlimitedEnabled: () => false,
        session: { options: { backend: "xrdap" } },
        consumerTypes: () => ({
            graphs: new Map([["watch", new Map([["x", "u32"]])]]),
            sidebar: new Map()
        }),
        host: {
            _rtt: { holdsProbe: () => rttHolds },
            _debugBridge: { hasSession: debug },
            _probeConnectionService: {
                getConfig: () => ({ probeSerial: serial }),
                getSuccessfulConnection: () => ({})
            },
            readElfSymbols: () => ({ memory: { sections: [] } })
        }
    });

    const cfg = {
        get: (key, fallback) => {
            if (key === "transport") return "auto";
            if (key === "samplingAdapterSpeedKhz") return 8000;
            return fallback;
        }
    };
    const items = [{ name: "x", address: 0x20000000, size: 4 }];
    assert.strictEqual(
        selectXrDapSessionConfig({
            controller: makeController({ rttHolds: true }),
            cfg,
            debuggerCfg: "interface/cmsis-dap.cfg",
            mcuCore: "target/stm32f4x.cfg",
            activeItems: items,
            intervalMs: 1
        }),
        null
    );
    const ok = selectXrDapSessionConfig({
        controller: makeController(),
        cfg,
        debuggerCfg: "interface/cmsis-dap.cfg",
        mcuCore: "target/stm32f4x.cfg",
        activeItems: items,
        intervalMs: 1
    });
    assert.strictEqual(ok.backend, "xrdap");
    assert.strictEqual(ok.clockHz, 8000000);
    assert.strictEqual(canKeepXrDapSession(makeController(), items), true);
    assert.strictEqual(
        canKeepXrDapSession(makeController(), [{ name: "x", address: 0x20000000, size: 16, isComposite: true }]),
        false
    );
});

console.log("XRDAP plan tests passed");
