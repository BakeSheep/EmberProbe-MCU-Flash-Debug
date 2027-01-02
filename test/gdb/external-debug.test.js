"use strict";

// Real ARM GDB against an in-memory target; never opens hardware.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { EmberDebugSession } = require("../../src/debug/session");
const { inspectElf } = require("../../src/elfFile");
const { RspMemory } = require("./rsp-memory");

(async () => {
    const output = path.resolve(__dirname, "../../test-results");
    fs.mkdirSync(output, { recursive: true });
    const root = fs.mkdtempSync(path.join(output, "external-native-"));
    const executable = path.join(root, "app.elf");
    execFileSync(
        process.env.IMAGE_CXX || "arm-none-eabi-g++",
        [
            "-g",
            "-O0",
            "-mcpu=cortex-m4",
            "-mthumb",
            "-nostdlib",
            "-Wl,-Ttext=0x08000000,-Tdata=0x20000000,-e,imageCheckpoint",
            path.resolve(__dirname, "../fixtures/images-primary.cpp"),
            "-o",
            executable
        ],
        { windowsHide: true }
    );
    const target = new RspMemory();
    const reply = target.reply.bind(target);
    target.reply = (packet) => (packet.startsWith("qRcmd,") ? "E01" : reply(packet));
    const gdbTarget = await target.start();
    try {
        // Reconnect to the same externally owned server after each Stop.
        for (const mode of ["remote", "extended-remote"]) {
            const session = new EmberDebugSession();
            session.setRunAsServer(true);
            const events = [];
            session.sendEvent = (event) => events.push(event);
            try {
                const writtenBefore = target.writes.length;
                await session.handle("attach", {
                    request: "attach",
                    servertype: "external",
                    executable,
                    gdbPath: process.env.IMAGE_GDB || "arm-none-eabi-gdb",
                    gdbTarget,
                    __emberprobeExternalMode: mode,
                    prettyPrintingMode: "raw"
                });
                await session.handle("configurationDone", {});
                assert(events.some((event) => event.event === "stopped" && event.body.threadId === 1));
                assert.strictEqual(target.writes.length, writtenBefore, "attach never downloads firmware");
                assert.strictEqual((await session.handle("threads", {})).threads.length, 1);
                const stack = await session.handle("stackTrace", { threadId: 1, levels: 1 });
                assert.strictEqual(stack.stackFrames.length, 1);
                const depth = Number((await session.mi.command("-stack-info-depth 1000")).depth);
                assert(depth > 0 && depth < 1000, "the memory fixture has a bounded stack");
                assert.deepStrictEqual(
                    await session.handle("stackTrace", { threadId: 1, startFrame: depth, levels: 1 }),
                    { stackFrames: [], totalFrames: depth },
                    "real GDB's end-of-stack error becomes an empty DAP page"
                );
                await session.handle("writeMemory", { memoryReference: "0x20000000", data: "AQIDBA==" });
                const bytes = await session.handle("readMemory", { memoryReference: "0x20000000", count: 4 });
                assert.strictEqual(bytes.data, "AQIDBA==");
                const repl = (expression) => session.handle("evaluate", { context: "repl", expression });
                assert.deepStrictEqual(await repl("info registers"), { result: "", variablesReference: 0 });
                await repl("bt");
                await repl("x/4bx 0x20000000");
                await assert.rejects(session.handle("scopes", { frameId: stack.stackFrames[0].id }), /Stale/);
                await assert.rejects(repl("emberprobe-undefined-command"), /Undefined command/);
                assert(!session.ended, "a CLI error keeps the external session attached");
                await assert.rejects(session.handle("restart", {}), /unsupported/);
                await session.handle("disconnect", {});
                assert(events.some((event) => event.event === "emberprobe.externalGdbProcess" && event.body.exited));
                assert(target.server.listening, "Stop must leave the external server alive");
                assert(
                    !target.packets.some((packet) => /^(?:qRcmd,|k$|vKill|D(?:;|$))/.test(packet)),
                    "no monitor, target kill or detach packet"
                );
            } finally {
                await session.close();
            }
        }
        console.log("Real ARM GDB external remote/extended-remote attach, memory, disconnect and reconnect passed");
        for (const request of ["attach", "launch"]) {
            const session = new EmberDebugSession({
                mode: "probe-rs",
                capabilities: { dataBreakpoints: false, rtos: false }
            });
            session.setRunAsServer(true);
            const events = [];
            session.sendEvent = (event) => events.push(event);
            assert.strictEqual((await session.handle("initialize", {})).supportsDataBreakpoints, false);
            const before = target.packets.length;
            try {
                await session.handle(request, {
                    request,
                    executable,
                    gdbTarget,
                    gdbPath: process.env.IMAGE_GDB || "arm-none-eabi-gdb",
                    __emberprobeNativeDebug: true,
                    __emberprobeNativeElfSha256: (await inspectElf(executable)).sha256,
                    runToEntryPoint: "",
                    prettyPrintingMode: "raw"
                });
                await session.handle("configurationDone", {});
                assert(!events.some((event) => event.event === "capabilities"));
                assert.strictEqual((await session.handle("threads", {})).threads.length, 1);
                assert(!target.packets.slice(before).some((packet) => /^(?:qRcmd,|vFlash|X|M)/.test(packet)));
                await session.handle("disconnect", {});
            } finally {
                await session.close();
            }
        }
        console.log("Real ARM GDB native-mode attach and launch avoid OpenOCD controls and duplicate programming");
    } finally {
        await target.stop();
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
