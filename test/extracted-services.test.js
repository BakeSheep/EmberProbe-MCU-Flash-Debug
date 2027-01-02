"use strict";
const assert = require("assert");
const { assertColumn, assertFields } = require("./helpers/assertions");
const { WatchListStore, appendMissingWatchItems } = require("../src/services/watchListStore");
const { createChipParser } = require("../src/chip/parser");
const { parseDwarf } = require("../src/dwarf");
const { withService } = require("./helpers/service-fixture");
const { scenario } = require("./helpers/scenario");
const { CACHE_KEYS } = require("../src/cacheKeys");
(async () => {
    const existing = [
        { name: "shared", type: "f32" },
        { name: "chartOnly", type: "u32" }
    ];
    const merged = appendMissingWatchItems(existing, [
        { name: "shared", type: "u8" },
        { name: "sidebarOnly", type: "i16" },
        { name: "sidebarOnly", type: "u32" },
        null
    ]);
    assertColumn(merged, "name", ["shared", "chartOnly", "sidebarOnly"]);
    assert.strictEqual(merged[0].type, "f32", "chart-specific watch type must win for duplicate names");
    assertColumn(existing, "name", ["shared", "chartOnly"]);
    await withService(async (fixture) => {
        let symbols = [{ name: "tick", address: 1 }],
            changed = 0;
        const errors = [];
        const store = new WatchListStore({
            state: fixture.context.workspaceState,
            symbols: () => symbols,
            normalize: (items) => items.map((item) => ({ ...item, address: symbols[0].address })),
            onChanged: () => changed++,
            onError: (error) => errors.push(error)
        });
        await store.save("watch", [{ name: "tick", address: 0 }]);
        assert.strictEqual(store.read("watch")[0].address, 1);
        assert.strictEqual(store.read("watch"), store.read("watch"));
        await scenario("Save write card presentation changes without restarting sampling", async () => {
            const key = CACHE_KEYS.sidebarWriteList;
            const item = { name: "tick", type: "u32", min: 0, max: 10, value: 2 };
            assert.strictEqual(await store.save(key, [item]), true);
            const before = changed;
            const next = { ...item, value: 3, max: 12 };
            assert.strictEqual(await store.save(key, [next]), false);
            assert.strictEqual(changed, before);
            assert.strictEqual(store.read(key)[0].value, 3);
            assert.strictEqual(await store.save(key, [{ ...next, type: "i32" }]), true);
            assert.strictEqual(changed, before + 1);
        });
        symbols = [{ name: "tick", address: 2 }];
        store.invalidate("watch");
        assert.strictEqual(store.read("watch")[0].address, 2);
        const rebound = await store.rebind(["watch", "watch", "empty"], symbols);
        assert.strictEqual(rebound.size, 2);
        assert.strictEqual(fixture.state.get("watch")[0].address, 2);
        await store.rebind(["watch"], symbols);
        assert.ok(changed >= 3);
        store.invalidate();
        symbols = null;
        assert.deepStrictEqual(store.read("watch"), []);
        assert.strictEqual(errors.length, 1);
    });
    const parser = createChipParser("stm32f1x.cfg");
    for (const line of [
        "",
        "EP_KV name stm32f1x.cpu",
        "EP_KV state halted",
        "EP_KV endian little",
        "EP_KV transport swd",
        "EP_KV unknown ignored",
        "pc (/32): 0x08000100",
        "sp (/32): 0x20002000",
        "lr (/32): 0x08000004",
        "0xe000ed00: 410fc241",
        "0xe0042000: 10016413",
        "0x1fff7a22: 00000200",
        "0x1fff7a10: 11223344 55667788 99aabbcc",
        "CMSIS-DAP: FW Version = 2.0",
        "SWD DPIDR 0x2ba01477",
        "Info : clock speed 4000 kHz",
        "Info : Target voltage: 3.300000",
        "Info : flash 'stm32f2x' found at 0x08000000",
        "Info : halted due to breakpoint, current mode: Thread"
    ])
        parser.handleLine(line);
    const info = parser.finish(0);
    assert.strictEqual(info.core, "Cortex-M4");
    assertFields(info, {
        deviceId: "0x413",
        transport: "SWD",
        targetState: "halted",
        flashSize: "512 KiB",
        flashSizeSource: "register_family",
        flashSizeAddress: "0x1FFF7A22",
        flashSizeRawKb: 512
    });
    assert.ok(info.uid);
    {
        const logOnly = createChipParser("stm32h7x.cfg");
        logOnly.handleLine("Info : [cpu] Cortex-M7 r1p1 processor detected");
        logOnly.handleLine("Info : flash size probed value 2048");
        const logInfo = logOnly.finish(0);
        assertFields(logInfo, {
            flashSize: "2048 KiB",
            flashSizeSource: "openocd_log",
            flashSizeAddress: undefined,
            flashSizeRawKb: undefined
        });
    }
    for (const [line, name] of [
        ["STLINK V2J37S7", "ST-Link"],
        ["J-Link", "J-Link"],
        ["DAPLink", "DAPLink"],
        ["CMSIS-DAPv2", "CMSIS-DAP"]
    ]) {
        const p = createChipParser("nordic/nrf52.cfg");
        p.handleLine(line);
        p.handleLine("Info : [cpu] Cortex-M4 r0p1 processor detected");
        p.handleLine("JTAG tap: cpu");
        assert.strictEqual(p.finish(0).probeName, name);
    }
    const missing = createChipParser("unknown.cfg");
    assert.throws(
        () => missing.finish(0),
        (error) => error.i18nKey === "chip.noInfo"
    );
    assert.throws(
        () => missing.finish(1),
        (error) => error.i18nKey === "chip.exitCode"
    );
    missing.handleLine("Error: target unavailable");
    assert.throws(() => missing.finish(1), /target unavailable/);
    const tail = createChipParser("unknown.cfg");
    for (let i = 0; i < 405; i++) tail.handleLine("unrecognized " + i);
    assert.strictEqual(tail.rawLines().length, 400);
    assert.throws(() => tail.finish(1), /404/);
    const invalid = parseDwarf(Buffer.from("not elf"));
    assert.strictEqual(invalid.types.size, 0);
    assert.ok(invalid.diagnostics.some((d) => d.code === "DWARF_INVALID_ELF"));
    console.log("Watch list and parser behavior tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
