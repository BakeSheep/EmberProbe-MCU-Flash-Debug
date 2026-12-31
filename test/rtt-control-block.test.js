"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { normalizeRttSettings, parseChannelList, resolveControlBlock } = require("../src/rttControlBlock");

const code = (expected) => (error) => error.code === expected;
const rttSymbol = { name: "_SEGGER_RTT", address: 0x20000400, size: 168 };
const sections = [
    { name: ".text", addr: 0x08000000, size: 0x4000, flags: 0x6 },
    { name: ".data", addr: 0x20000000, size: 0x100, flags: 0x3 },
    { name: ".bss", addr: 0x20000100, size: 0x2000, flags: 0x3 },
    { name: "._user_heap_stack", addr: 0x20002100, size: 0x600, flags: 0x3 },
    { name: ".sram4", addr: 0x38000000, size: 0x8000, flags: 0x3 },
    { name: ".debug_info", addr: 0, size: 0x9000, flags: 0 }
];

scenario("mixed channel settings are frozen, preserve firmware modes and reject ambiguous selections", () => {
    const input = { channels: [0, { index: 1, mode: "trim" }], pollingIntervalMs: 0 };
    const result = normalizeRttSettings(input);
    const defaults = { format: "text", encoding: "utf-8" };
    assert.deepStrictEqual(result.channels, [
        { index: 0, ...defaults, down: 0 },
        { index: 1, mode: "trim", ...defaults, down: 1 }
    ]);
    assert.strictEqual(result.pollingIntervalMs, 100);
    assert.strictEqual(result.configuredPollingIntervalMs, 0);
    input.channels[1].mode = "block";
    assert.strictEqual(result.channels[1].mode, "trim");
    assert.ok(Object.isFrozen(result.channels[1]));
    assert.strictEqual(normalizeRttSettings().pollingIntervalMs, 10);
    for (const channels of [
        [],
        [1, { index: 1 }],
        [{ index: 0, mode: "unknown" }],
        [{ index: 0, address: 0 }],
        [null],
        [256]
    ])
        assert.throws(() => normalizeRttSettings({ channels }), code("RTT_INVALID_CHANNELS"));
    for (const pollingIntervalMs of [-1, 60001, 1.5, "10"])
        assert.throws(() => normalizeRttSettings({ pollingIntervalMs }), code("RTT_INVALID_INTERVAL"));
});

scenario("channels take a format, an encoding and a down channel, and bad values are refused", () => {
    const { channels, encoding } = normalizeRttSettings({
        encoding: "gbk",
        channels: [0, { index: 1, format: "hex", encoding: "latin1", down: 3 }, { index: 2, format: "defmt" }]
    });
    assert.strictEqual(encoding, "gbk");
    assert.deepStrictEqual(channels, [
        { index: 0, format: "text", encoding: "gbk", down: 0 },
        { index: 1, format: "hex", encoding: "latin1", down: 3 },
        { index: 2, format: "defmt", encoding: "gbk", down: 2 }
    ]);
    for (const settings of [
        { encoding: "koi8-r" },
        { channels: [{ index: 0, format: "json" }] },
        { channels: [{ index: 0, encoding: "utf-16" }] },
        { channels: [{ index: 0, down: 256 }] },
        { channels: [{ index: 0, input: true }] }
    ])
        assert.throws(() => normalizeRttSettings(settings), { code: "RTT_INVALID_CHANNELS" });
});

scenario("symbol names are case-sensitive and duplicates are rejected", () => {
    const block = resolveControlBlock({ symbols: [{ name: "_segger_rtt", address: 0x20000400 }], sections });
    assert.strictEqual(block.source, "sections");
    assert.throws(
        () =>
            resolveControlBlock({
                symbols: [
                    { name: "_SEGGER_RTT", elfName: "_SEGGER_RTT", address: 0x20000400, addressAmbiguous: true },
                    {
                        name: "a.c::_SEGGER_RTT",
                        elfName: "_SEGGER_RTT",
                        address: 0x20000800,
                        displayName: "a.c::_SEGGER_RTT"
                    }
                ]
            }),
        code("RTT_CONTROL_BLOCK_AMBIGUOUS")
    );
});

scenario("invalid addresses are rejected", () => {
    for (const value of ["0x100000000", "-1", "20000000h", "0x", 1.5, "0x2000 0000"])
        assert.throws(
            () => resolveControlBlock({ settings: { controlBlockAddress: value } }),
            code("RTT_INVALID_ADDRESS")
        );
    assert.throws(
        () => resolveControlBlock({ settings: { controlBlockAddress: "0xFFFFFFF0" } }),
        code("RTT_INVALID_ADDRESS")
    );
    // Empty settings mean "not configured"
    assert.strictEqual(
        resolveControlBlock({ settings: { controlBlockAddress: "" }, symbols: [rttSymbol] }).source,
        "symbol"
    );
});

scenario("an unexpected channel listing is a parse error", () => {
    assert.throws(() => parseChannelList(""), code("RTT_PARSE_ERROR"));
    assert.throws(() => parseChannelList("{\n}\n{\n}\n"), code("RTT_PARSE_ERROR"));
});
