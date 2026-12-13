"use strict";

const assert = require("assert");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");
const { runOpenOcdOnce } = require("../src/services/openocdExec");

function fakeChild() {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
        child.killed = true;
    };
    return child;
}

function resolver(executable = "openocd") {
    return () => ({
        executable,
        scriptsRoot: "/trusted/openocd/scripts",
        cwd: "/trusted/openocd/scripts",
        probePath: "/trusted/openocd/scripts/interface/cmsis-dap.cfg",
        targetPath: "/trusted/openocd/scripts/target/stm32f4x.cfg"
    });
}

(async () => {
    // stdout/stderr are split into lines independently; interleaved chunks and trailing partial lines must not
    // contaminate each other.
    const lines = [];
    let capturedArgs = null;
    const child = fakeChild();
    const success = runOpenOcdOnce({
        executable: "openocd",
        probe: "cmsis-dap.cfg",
        target: "stm32f4x.cfg",
        cwd: "/tmp",
        timeoutMs: 1000,
        buildCommands: () => ["init", "shutdown"],
        resolveLaunch: resolver(),
        onLine: (line) => lines.push(line),
        spawnImpl: (_file, args) => {
            capturedArgs = args;
            process.nextTick(() => {
                child.stdout.write("\x1b[31mfirst\x1b[0m\r\npart");
                child.stderr.write("diagnostic\nerror tail");
                child.stdout.write("ial\n");
                child.stdout.write("stdout tail");
                child.emit("close", 0);
            });
            return child;
        }
    });
    const completed = await success;
    assert.deepStrictEqual(lines, ["first", "diagnostic", "partial", "stdout tail", "error tail"]);
    assert.deepStrictEqual(completed.openocdTail, lines);
    assert.strictEqual(completed.exitCode, 0);
    assert.deepStrictEqual(capturedArgs, [
        "-s",
        "/trusted/openocd/scripts",
        "-f",
        "/trusted/openocd/scripts/interface/cmsis-dap.cfg",
        "-f",
        "/trusted/openocd/scripts/target/stm32f4x.cfg",
        "-c",
        "bindto 127.0.0.1",
        "-c",
        "tcl_port disabled",
        "-c",
        "gdb_port disabled",
        "-c",
        "telnet_port disabled",
        "-c",
        "init",
        "-c",
        "shutdown"
    ]);

    const usbChild = fakeChild();
    const failure = await runOpenOcdOnce({
        executable: "fake",
        probe: "jlink.cfg",
        target: "stm32f4x.cfg",
        transport: "swd",
        resolveLaunch: resolver(),
        buildCommands: () => ["init"],
        spawnImpl: (_file, args) => {
            assert(
                args.indexOf("transport select swd") > args.indexOf("/trusted/openocd/scripts/interface/cmsis-dap.cfg")
            );
            assert(args.indexOf("transport select swd") < args.indexOf("/trusted/openocd/scripts/target/stm32f4x.cfg"));
            process.nextTick(() => {
                usbChild.stderr.write("Error: LIBUSB_ERROR_NOT_");
                usbChild.stderr.write("FOUND\n" + "Info: subsequent output\n".repeat(30) + "Error: init failed");
                usbChild.emit("close", 1);
            });
            return usbChild;
        }
    });
    assert.strictEqual(failure.diagnostic.code, "PROBE_NOT_FOUND");
    assert(!failure.openocdTail.some((line) => line.includes("LIBUSB")), "diagnosis must precede display truncation");

    const crashChild = fakeChild();
    const crash = await runOpenOcdOnce({
        executable: "fake",
        probe: "cmsis-dap.cfg",
        probeSerial: "0001234",
        target: "stm32h7x.cfg",
        resolveLaunch: resolver("/trusted/openocd"),
        buildCommands: () => ["init"],
        spawnImpl: () => {
            process.nextTick(() => {
                crashChild.stderr.write("*** buffer overflow detected ***: terminated\n");
                crashChild.emit("close", null, "SIGABRT");
            });
            return crashChild;
        }
    });
    assert.strictEqual(crash.exitCode, null);
    assert.strictEqual(crash.signal, "SIGABRT");
    assert.strictEqual(crash.diagnostic.code, "OPENOCD_NATIVE_CRASH");
    assert.strictEqual(crash.diagnostic.details.executable, "/trusted/openocd");
    assert.strictEqual(crash.diagnostic.details.signal, "SIGABRT");
    assert.strictEqual(crash.diagnostic.details.probeSerial, "0001234");

    // Synchronous spawn failures and asynchronous error events have the same ENOENT semantics.
    const enoent = Object.assign(new Error("missing"), { code: "ENOENT" });
    await assert.rejects(
        runOpenOcdOnce({
            executable: "/missing/openocd",
            probe: "p.cfg",
            target: "t.cfg",
            buildCommands: () => [],
            resolveLaunch: resolver("/missing/openocd"),
            spawnImpl: () => {
                throw enoent;
            }
        }),
        (error) => error.i18nKey === "run.notFound" && error.i18nParams.path === "/missing/openocd"
    );
    const errorChild = fakeChild();
    await assert.rejects(
        runOpenOcdOnce({
            executable: "/missing/openocd",
            probe: "p.cfg",
            target: "t.cfg",
            buildCommands: () => [],
            resolveLaunch: resolver("/missing/openocd"),
            spawnImpl: () => {
                process.nextTick(() => errorChild.emit("error", enoent));
                return errorChild;
            }
        }),
        (error) => error.i18nKey === "run.notFound"
    );

    // A timeout settles only once and tries to terminate the child process.
    const timeoutChild = fakeChild();
    await assert.rejects(
        runOpenOcdOnce({
            executable: "openocd",
            probe: "p.cfg",
            target: "t.cfg",
            timeoutMs: 10,
            buildCommands: () => ["init"],
            resolveLaunch: resolver(),
            spawnImpl: () => timeoutChild
        }),
        (error) => error.code === "OPENOCD_TIMEOUT"
    );
    assert.strictEqual(timeoutChild.killed, true);

    // Resource ownership must survive a timeout/output failure until the child closes.
    for (const mode of ["timeout", "output", "kill-error"]) {
        const ownedChild = fakeChild();
        if (mode === "kill-error")
            ownedChild.kill = () => {
                ownedChild.killed = true;
                ownedChild.emit("error", new Error("kill failed"));
                throw new Error("kill failed");
            };
        let settled = false;
        const pending = runOpenOcdOnce({
            executable: "openocd",
            probe: "p.cfg",
            target: "t.cfg",
            timeoutMs: mode === "output" ? 1000 : 10,
            waitForCloseOnTimeout: true,
            buildCommands: () => [],
            resolveLaunch: resolver(),
            spawnImpl: () => ownedChild
        }).then(
            () => {
                settled = true;
            },
            (error) => {
                settled = true;
                throw error;
            }
        );
        ownedChild.stderr.write("EP_FLASH_STAGE=reset_init\n");
        if (mode === "output") ownedChild.stdout.write("x".repeat(65537));
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.strictEqual(ownedChild.killed, true);
        assert.strictEqual(settled, false);
        const rejected = assert.rejects(
            pending,
            (error) =>
                error.code === (mode === "output" ? "OPENOCD_OUTPUT_LIMIT" : "OPENOCD_TIMEOUT") &&
                error.stage === "reset_init" &&
                error.details.resultUnknown &&
                error.details.openocdTail.includes("EP_FLASH_STAGE=reset_init")
        );
        ownedChild.emit("close", null);
        await rejected;
    }

    // Verified bridged TCP filters paired 10035 drain noise, keeps orphans, and diagnoses pure 10035 as timeout.
    const tcpResolver = () => ({
        executable: "openocd",
        scriptsRoot: "/trusted/openocd/scripts",
        cwd: "/trusted/openocd/scripts",
        probePath: "/trusted/openocd/scripts/interface/cmsis-dap-tcp.cfg",
        targetPath: "/trusted/openocd/scripts/target/stm32f4x.cfg"
    });
    const pure10035Lines = [];
    const pure10035Child = fakeChild();
    const pure10035 = await runOpenOcdOnce({
        executable: "openocd",
        probe: "cmsis-dap-tcp.cfg",
        target: "stm32f4x.cfg",
        backendKind: "tcp",
        cmsisDapTcp: { host: "127.0.0.1", port: 5511 },
        resetConfig: "none",
        resolveLaunch: tcpResolver,
        buildCommands: () => ["init"],
        onLine: (line) => pure10035Lines.push(line),
        spawnImpl: (_file, args) => {
            assert.ok(args.includes("cmsis-dap tcp host 127.0.0.1"));
            assert.ok(args.includes("reset_config none"));
            process.nextTick(() => {
                pure10035Child.stderr.write(
                    "Error: CMSIS-DAP: error reading header\n" +
                        "Error on socket 'peek_socket': WSAGetLastError==10035\n"
                );
                pure10035Child.emit("close", 1);
            });
            return pure10035Child;
        }
    });
    assert.deepStrictEqual(pure10035Lines, []);
    assert.deepStrictEqual(pure10035.openocdTail, []);
    assert.strictEqual(pure10035.diagnostic.code, "OPENOCD_CONNECTION_TIMEOUT");

    const orphanLines = [];
    const orphanChild = fakeChild();
    const orphan = await runOpenOcdOnce({
        executable: "openocd",
        probe: "cmsis-dap-tcp.cfg",
        target: "stm32f4x.cfg",
        backendKind: "tcp",
        cmsisDapTcp: { host: "127.0.0.1", port: 5511 },
        resolveLaunch: tcpResolver,
        buildCommands: () => ["init"],
        onLine: (line) => orphanLines.push(line),
        spawnImpl: () => {
            process.nextTick(() => {
                orphanChild.stderr.write("Error: CMSIS-DAP: error reading header\n");
                orphanChild.emit("close", 1);
            });
            return orphanChild;
        }
    });
    assert.deepStrictEqual(orphanLines, ["Error: CMSIS-DAP: error reading header"]);
    assert.deepStrictEqual(orphan.openocdTail, ["Error: CMSIS-DAP: error reading header"]);

    // Ordinary USB run ignores mistakenly passed TCP/resetConfig flags and never strips drain lines.
    const mistakenUsbLines = [];
    const mistakenUsbChild = fakeChild();
    let mistakenUsbArgs = null;
    await runOpenOcdOnce({
        executable: "openocd",
        probe: "stlink.cfg",
        target: "stm32f4x.cfg",
        backendKind: "tcp",
        resetConfig: "none",
        resolveLaunch: () => ({
            executable: "openocd",
            scriptsRoot: "/trusted/openocd/scripts",
            cwd: "/trusted/openocd/scripts",
            probePath: "/trusted/openocd/scripts/interface/stlink.cfg",
            targetPath: "/trusted/openocd/scripts/target/stm32f4x.cfg"
        }),
        buildCommands: () => ["init"],
        onLine: (line) => mistakenUsbLines.push(line),
        spawnImpl: (_file, args) => {
            mistakenUsbArgs = args;
            process.nextTick(() => {
                mistakenUsbChild.stderr.write(
                    "Error: CMSIS-DAP: error reading header\n" +
                        "Error on socket 'peek_socket': WSAGetLastError==10035\n"
                );
                mistakenUsbChild.emit("close", 1);
            });
            return mistakenUsbChild;
        }
    });
    assert.strictEqual(
        mistakenUsbArgs.some((arg) => /cmsis-dap tcp|reset_config/.test(arg)),
        false,
        "mistaken bridged options on USB must not emit cmsis-dap tcp or reset_config"
    );
    assert.deepStrictEqual(mistakenUsbLines, [
        "Error: CMSIS-DAP: error reading header",
        "Error on socket 'peek_socket': WSAGetLastError==10035"
    ]);
    console.log("OpenOCD one-shot executor tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
