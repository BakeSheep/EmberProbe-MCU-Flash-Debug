"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const {
    createXrDapNative,
    resolveXrDapLibraryPath,
    decodePackedFrames,
    parseVendorStatus
} = require("../src/xrdapNative");

async function testNativeFfiBinding() {
    const packed = Buffer.alloc(48);
    packed.writeBigUInt64LE(42n, 0);
    packed.writeBigUInt64LE(1200n, 8);
    packed.writeBigInt64LE(1_700_000_000_000n, 16);
    packed.writeUInt32LE(0b11, 24);
    packed.writeUInt32LE(0b10, 28);
    packed.writeBigUInt64LE(0x0123_4567_89ab_cdefn, 32);
    packed.writeBigUInt64LE(0n, 40);
    const decoded = decodePackedFrames(packed, 1, [
        { name: "ok64", size: 8 },
        { name: "err", size: 4 }
    ]);
    assert.strictEqual(decoded.length, 1);
    assert.strictEqual(decoded[0].tick, 42n);
    assert.strictEqual(decoded[0].values[0].bytes.readBigUInt64LE(0), 0x0123_4567_89ab_cdefn);
    assert.strictEqual(decoded[0].values[1].failed, true);

    assert.deepStrictEqual(parseVendorStatus("命令 0x83 返回状态 0x04：没有连接目标"), {
        command: 0x83,
        status: 0x04
    });
    assert.deepStrictEqual(parseVendorStatus("Command 0x85 returned status 0x02: not sampling"), {
        command: 0x85,
        status: 0x02
    });
    assert.strictEqual(parseVendorStatus("xrdap_sub_start failed"), null);
    assert.strictEqual(parseVendorStatus(""), null);

    if (!["win32", "linux"].includes(process.platform) || process.arch !== "x64") {
        console.log("Skipping XR-DAP native library test on", process.platform, process.arch);
        return;
    }

    const libPath = resolveXrDapLibraryPath();
    assert.ok(libPath, "The XR-DAP library should exist in resources/xrdap for this platform");
    const native = createXrDapNative(libPath);
    assert.strictEqual(native.available, true, native.reason || "native should load");
    const rebound = createXrDapNative(libPath);
    assert.strictEqual(rebound.available, true, rebound.reason || "rebinding should reuse registered koffi types");

    const discovered = await native.discover(false, 200);
    assert.ok(Array.isArray(discovered), "discover should return an array");

    await assert.rejects(
        () => native.open("tcp:127.0.0.1:1", 100),
        (err) => err && typeof err.message === "string" && err.message.length > 0 && err.rc < 0
    );
    await assert.rejects(
        () => native.close(null).then(() => native.connectSwd(null, 4_000_000)),
        (err) => err && err.code === "XRDAP_INVALID_ARG"
    );
    await assert.rejects(
        () => native.writeStatic(null, [{ ap: 0, size: 8, id: 0, addr: 0x2000_0000, value64: 1n }]),
        (err) => err && err.code === "XRDAP_INVALID_ARG"
    );
}

(async () => {
    await scenario("xrdapNative koffi binding and error propagation", testNativeFfiBinding);
    console.log("XRDAP native FFI tests passed");
})().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
