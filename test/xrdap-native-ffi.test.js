"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { createXrDapNative, resolveXrDapLibraryPath, decodePackedFrames } = require("../src/xrdapNative");

async function testNativeFfiBinding() {
    const packed = Buffer.alloc(40);
    packed.writeBigUInt64LE(42n, 0);
    packed.writeBigUInt64LE(1200n, 8);
    packed.writeBigInt64LE(1_700_000_000_000n, 16);
    packed.writeUInt32LE(0b11, 24);
    packed.writeUInt32LE(0b10, 28);
    packed.writeUInt32LE(0x1234, 32);
    packed.writeUInt32LE(0, 36);
    const decoded = decodePackedFrames(packed, 1, [
        { name: "ok", size: 2 },
        { name: "err", size: 4 }
    ]);
    assert.strictEqual(decoded.length, 1);
    assert.strictEqual(decoded[0].tick, 42n);
    assert.strictEqual(decoded[0].values[0].bytes.readUInt16LE(0), 0x1234);
    assert.strictEqual(decoded[0].values[1].failed, true);

    if (process.platform !== "win32" || process.arch !== "x64") {
        console.log("Skipping win32-x64 native DLL test on", process.platform, process.arch);
        return;
    }

    const libPath = resolveXrDapLibraryPath();
    assert.ok(libPath, "staged xrdap_ffi.dll should exist in resources/xrdap/win32-x64/");
    const native = createXrDapNative(libPath);
    assert.strictEqual(native.available, true, native.reason || "native should load");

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
}

(async () => {
    await scenario("xrdapNative koffi binding and error propagation", testNativeFfiBinding);
    console.log("XRDAP native FFI tests passed");
})().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
