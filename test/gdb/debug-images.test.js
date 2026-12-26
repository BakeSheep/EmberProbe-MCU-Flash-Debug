"use strict";

// Opt-in real ARM GDB and BFD acceptance against a memory-only RSP target, never hardware.
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { MAX_ELF_BYTES } = require("../../src/elfFile");
const { MiClient, quote } = require("../../src/debug/mi");
const { RuntimeVerifier } = require("../../src/debug/runtimeVerifier");
const { EmberDebugSession } = require("../../src/debug/session");
const { normalizeDebugImages } = require("../../src/services/debugImages");
const { FreeRtosSnapshot } = require("../../src/services/freeRtosSnapshot");
const { buildElf32 } = require("../helpers/elf-fixture");
const { scenario } = require("../helpers/scenario");
const { RspMemory } = require("./rsp-memory");

(async () => {
    const outputRoot = path.resolve(__dirname, "../../test-results");
    fs.mkdirSync(outputRoot, { recursive: true });
    const root = fs.mkdtempSync(path.join(outputRoot, "images-native-"));
    const compiler = process.env.IMAGE_CXX || "arm-none-eabi-g++";
    const gdb = process.env.IMAGE_GDB || "arm-none-eabi-gdb";
    const nm = process.env.IMAGE_NM || "arm-none-eabi-nm";
    const objcopy = process.env.IMAGE_OBJCOPY || "arm-none-eabi-objcopy";
    const primary = path.join(root, "primary.elf"),
        secondary = path.join(root, "secondary.elf");
    const hex = path.join(root, "flash.hex"),
        bin = path.join(root, "payload's.bin");
    const memory = new RspMemory();
    const mi = new MiClient();
    const adapter = new EmberDebugSession({ mi });
    const diagnostics = [];
    let passed = false;
    adapter.setRunAsServer(true);
    adapter.sendEvent = (event) => {
        if (event.event === "output") diagnostics.push(event.body.output);
    };
    try {
        for (const [name, output] of [
            ["primary", primary],
            ["secondary", secondary]
        ]) {
            execFileSync(
                compiler,
                [
                    "-g",
                    "-O0",
                    "-mcpu=cortex-m4",
                    "-mthumb",
                    "-nostdlib",
                    "-Wl,-Ttext=0x08000000,-Tdata=0x20000000,-e,imageCheckpoint",
                    path.resolve(__dirname, `../fixtures/images-${name}.cpp`),
                    "-o",
                    output
                ],
                { windowsHide: true }
            );
        }
        execFileSync(objcopy, ["-O", "ihex", "--only-section=.data", secondary, hex], { windowsHide: true });
        const payload = Buffer.from([0, 35, 36, 125, 42, 255, 0x80, 7]);
        fs.writeFileSync(bin, payload);
        const target = await memory.start();
        adapter.config = {
            executable: primary,
            nmPath: nm,
            rtos: "FreeRTOS",
            ...normalizeDebugImages(
                {
                    symbolFiles: [primary, { file: secondary, offset: "0x10000" }],
                    loadFiles: [primary, { file: hex, offset: "0x20000" }, { file: bin, address: "0x20030000" }]
                },
                root
            )
        };
        adapter.rtosAware = true;
        mi.start(gdb, root);
        await mi.command("-gdb-set auto-load off");
        await mi.command("-gdb-set may-call-functions off");
        await adapter.debugImages.symbols();
        await mi.command(`-target-select extended-remote ${target}`);
        await adapter.debugImages.download();
        assert.deepStrictEqual(
            memory.read(0x20030000, payload.length),
            payload,
            "BIN loads at the explicit address, including RSP escaped bytes"
        );
        adapter.ready = true;
        const globals = await adapter.symbolDirectory.variables("globals");
        const duplicates = globals.filter((entry) => entry.name.startsWith("duplicateGlobal"));
        assert.strictEqual(duplicates.length, 2, diagnostics.join(""));
        assert(duplicates.every((entry) => entry.expression && entry.image));
        const evaluate = async (expr) => (await mi.command(`-data-evaluate-expression ${quote(expr)}`)).value;
        const addresses = await Promise.all(
            duplicates.map((entry) => evaluate(`(unsigned long)&(${entry.expression})`))
        );
        assert.notStrictEqual(addresses[0], addresses[1]);
        const expectedPrimary = (await evaluate(duplicates[0].expression)) === "17" ? duplicates[0] : duplicates[1];
        const expectedSecond = duplicates.find((entry) => entry !== expectedPrimary);
        assert.strictEqual(await evaluate(expectedPrimary.expression), "17");
        // Secondary symbols relocate by 0x10000; HEX downloads separately by 0x20000.
        const secondAddress = Number(BigInt(await evaluate(`(unsigned long)&(${expectedSecond.expression})`)));
        assert.strictEqual(memory.read(secondAddress + 0x10000, 4).readInt32LE(), 29);
        assert.strictEqual(memory.read(secondAddress, 4).readInt32LE(), 0);
        await mi.command(`-interpreter-exec console ${quote(`set variable ${expectedPrimary.expression} = 41`)}`);
        assert.strictEqual(await evaluate(expectedPrimary.expression), "41");
        assert.strictEqual(
            memory.read(secondAddress + 0x10000, 4).readInt32LE(),
            29,
            "assignment preserves the other image"
        );
        // OpenOCD can report a generic ARM architecture with an M-profile register description.
        // Keep this generic to exercise target identification independently of the ELF's CPU attributes.
        await mi.command("-gdb-set architecture arm");
        const architecture = await adapter.captureConsole(() =>
            mi.command('-interpreter-exec console "show architecture"')
        );
        assert.match(architecture, /"arm"/);
        const snapshot = await new FreeRtosSnapshot(adapter).snapshot();
        assert.deepStrictEqual(snapshot.diagnostics, [], diagnostics.join(""));
        assert(snapshot.kernel.supported && snapshot.kernel.symbolImage === primary);
        assert.strictEqual(snapshot.tasks[0].name, "Primary");
        assert.strictEqual(snapshot.tasks[0].priority, 3, "secondary TCB typedef cannot redirect layout resolution");
        assert.strictEqual(snapshot.tasks[0].stack.totalBytes, 32);
        // An image without Tag_CPU_arch makes GDB report its default "armv3m" on the same M-profile target.
        await mi.command("-gdb-set architecture armv3m");
        adapter.symbolDirectory.reset();
        const defaultArchitecture = await new FreeRtosSnapshot(adapter).snapshot();
        assert.deepStrictEqual(defaultArchitecture.diagnostics, [], diagnostics.join(""));
        assert.strictEqual(defaultArchitecture.kernel.supported, true);
        for (const expression of [
            "pxCurrentTCB = 0",
            "xSchedulerRunning = 0",
            "uxCurrentNumberOfTasks = 0",
            "pxDelayedTaskList = 0",
            "pxOverflowDelayedTaskList = 0",
            "pxReadyTasksLists[0].xListEnd.pxNext = 0"
        ])
            await mi.command(`-interpreter-exec console ${quote(`set variable ${expression}`)}`);
        const beforeTasks = await new FreeRtosSnapshot(adapter).snapshot();
        assert.strictEqual(beforeTasks.kernel.state, "not-started");
        assert.strictEqual(beforeTasks.partial, false);
        assert.deepStrictEqual(beforeTasks.tasks, []);
        assert.deepStrictEqual(beforeTasks.diagnostics, []);
        // Restore this memory-only target before continuing the image tests.
        await adapter.debugImages.download();
        const afterStartup = await new FreeRtosSnapshot(adapter).snapshot();
        assert.strictEqual(afterStartup.kernel.state, "running");
        assert.strictEqual(afterStartup.tasks[0].name, "Primary");
        assert.strictEqual(afterStartup.partial, false);
        Object.assign(
            adapter.config,
            normalizeDebugImages(
                {
                    symbolFiles: [
                        primary,
                        {
                            file: secondary,
                            offset: "0x10000",
                            textaddress: "0x8010000",
                            sections: [{ name: ".data", address: "0x20020000" }]
                        }
                    ]
                },
                root
            )
        );
        await adapter.debugImages.symbols();
        const sectionGlobals = await adapter.symbolDirectory.variables("globals");
        const relocatedSecond = sectionGlobals.find(
            (entry) => entry.image === secondary.replace(/\\/g, "/") && entry.name.startsWith("duplicateGlobal")
        );
        assert(relocatedSecond.expression);
        assert.strictEqual(
            await evaluate(relocatedSecond.expression),
            "29",
            "explicit section address overrides the uniform symbol offset"
        );
        adapter.config.loadFiles = undefined;
        await adapter.debugImages.download();
        assert.strictEqual(
            memory
                .read(Number(BigInt(await evaluate(`(unsigned long)&(${expectedPrimary.expression})`))), 4)
                .readInt32LE(),
            17,
            "default executable download uses its file addresses"
        );
        await scenario("Runtime verification reads real GDB target bytes and ignores writable sections", async () => {
            const verifier = new RuntimeVerifier(adapter);
            await verifier.prepare(primary);
            const before = memory.writes.length;
            const matched = await verifier.verify();
            assert.strictEqual(matched?.status, "match", JSON.stringify(matched));
            const original = memory.read(0x08000000, 1)[0];
            memory.memory.set(0x08000000, original ^ 0xff);
            const changed = await verifier.verify();
            assert.strictEqual(changed.status, "mismatch");
            assert.strictEqual(changed.address, 0x08000000);
            memory.memory.set(0x08000000, original);
            assert.strictEqual(memory.writes.length, before);
        });
        // Even an identical image must transfer again; no pre-download qCRC can skip it.
        const programmedWrites = memory.writes.length;
        const crcPackets = memory.packets.length;
        const visibleBefore = diagnostics.join("").length;
        const repeated = await adapter.debugImages.download();
        assert.strictEqual(repeated.firmware, "programmed", diagnostics.join("").slice(visibleBefore));
        assert(memory.writes.length > programmedWrites, "identical firmware is transferred again");
        assert(
            !memory.packets.slice(crcPackets).some((packet) => packet.startsWith("qCRC:")),
            "there is no pre-download CRC check"
        );
        const visible = diagnostics.join("").slice(visibleBefore);
        assert(!visible.includes("matched."), "per-section results stay out of the console");
        assert(!visible.includes("download skipped"), visible);
        // One flipped byte in the code section is a mismatch, and the normal download restores it.
        const repeatedWrites = memory.writes.length;
        const firstByte = memory.read(0x08000000, 1)[0];
        memory.memory.set(0x08000000, (firstByte ^ 0xff) & 0xff);
        assert.strictEqual((await adapter.debugImages.download()).firmware, "programmed");
        assert(memory.writes.length > repeatedWrites, "a changed image is downloaded");
        assert.strictEqual(memory.read(0x08000000, 1)[0], firstByte, "the download restores the changed byte");
        assert.strictEqual((await adapter.debugImages.download()).firmware, "programmed");
        await scenario("GDB downloads the executable selected by a pre-launch hook and keeps it selected", async () => {
            const alternate = path.join(root, "alternate firmware.elf");
            fs.copyFileSync(secondary, alternate);
            const gdbAlternate = alternate.replace(/\\/g, "/");
            adapter.config.preLaunchCommands = [`exec-file ${quote(gdbAlternate)}`];
            await adapter.debugImages.hooks("preLaunchCommands");
            assert.strictEqual((await adapter.debugImages.download(fs.statSync(primary))).customExecutable, true);
            assert.strictEqual(memory.read(0x20000000, 7).toString(), "Second\0");
            const { groups } = await mi.command("-list-thread-groups");
            assert.strictEqual(groups[0].executable.replace(/\\/g, "/"), gdbAlternate);
            delete adapter.config.preLaunchCommands;
            await adapter.debugImages.symbols();
        });
        await scenario("GDB directly downloads an ordinary ELF larger than the snapshot budget", async () => {
            const large = path.join(root, "large.elf");
            fs.copyFileSync(primary, large);
            fs.truncateSync(large, MAX_ELF_BYTES + 1);
            adapter.config.executable = large;
            await adapter.debugImages.symbols();
            const writes = memory.writes.length;
            assert.strictEqual((await adapter.debugImages.download(fs.statSync(large))).firmware, "programmed");
            assert.ok(memory.writes.length > writes);
            const { groups } = await mi.command("-list-thread-groups");
            assert.strictEqual(groups[0].executable.replace(/\\/g, "/"), large.replace(/\\/g, "/"));
            adapter.config.executable = primary;
            await adapter.debugImages.symbols();
        });
        await scenario(
            "Managed GDB writes independent calibration bytes for default and relocated scatter images",
            async () => {
                const config = adapter.config;
                const flash = 0x08080000;
                const calibration = Buffer.from([11, 22, 33, 44]);
                for (const scatter of [false, true]) {
                    const file = path.join(root, scatter ? "scatter-calibration.elf" : "calibration.elf");
                    const code = Buffer.from(scatter ? [1, 2, 3, 4, 5, 6, 7, 8] : [1, 2, 3, 4]);
                    fs.writeFileSync(
                        file,
                        buildElf32({
                            sections: [
                                { name: ".text", flags: 6, addr: flash, offset: 128, data: code, size: 4 },
                                { name: ".calibration", flags: 2, addr: flash + 0x1000, offset: 144, data: calibration }
                            ],
                            programHeaders: [{ offset: 128, vaddr: flash, filesz: code.length, flags: 5 }]
                        })
                    );
                    const offset = scatter ? 0x10000 : 0;
                    const start = flash + offset;
                    const address = start + 0x1000;
                    adapter.config = {
                        executable: scatter ? primary : file,
                        __emberprobeFlashBounds: true,
                        ...(scatter ? normalizeDebugImages({ loadFiles: [{ file, offset }] }, root) : {})
                    };
                    await adapter.debugImages.symbols();
                    let guard = "";
                    let approved = false;
                    memory.monitor = (command) => {
                        guard = command;
                        return approved ? "EP_FLASH_BOUNDS_OK\n" : "EP_FLASH_BOUNDS_ERROR Calibration outside bank\n";
                    };
                    const writes = memory.writes.length;
                    await assert.rejects(adapter.debugImages.download(), /Calibration outside bank/);
                    assert(guard.includes(`{${address} ${address + calibration.length}}`), guard);
                    assert(guard.includes(`{${start} ${start + code.length}}`), guard);
                    assert.strictEqual(memory.writes.length, writes);
                    approved = true;
                    assert.strictEqual((await adapter.debugImages.download()).firmware, "programmed");
                    assert.deepStrictEqual(memory.read(start, code.length), code);
                    assert.deepStrictEqual(memory.read(address, calibration.length), calibration);
                    if (!scatter) {
                        assert.strictEqual(await adapter.debugImages.compareSections(), "matched");
                        memory.memory.set(address, calibration[0] ^ 0xff);
                        assert.strictEqual(await adapter.debugImages.compareSections(), "mismatched");
                    }
                }
                memory.monitor = undefined;
                adapter.config = config;
                await adapter.debugImages.symbols();
            }
        );
        adapter.config.loadFiles = normalizeDebugImages(
            { loadFiles: [{ file: primary, offset: "0x40000" }] },
            root
        ).loadFiles;
        await adapter.debugImages.download();
        assert.strictEqual(
            memory
                .read(Number(BigInt(await evaluate(`(unsigned long)&(${expectedPrimary.expression})`))) + 0x40000, 4)
                .readInt32LE(),
            17,
            "ELF load offset relocates transfer addresses"
        );
        const checked = path.join(root, "checked.elf");
        execFileSync(objcopy, ["--only-section=.text", primary, checked], { windowsHide: true });
        adapter.config.executable = checked;
        adapter.config.loadFiles = undefined;
        adapter.config.__emberprobeFlashBounds = true;
        let guardReply = "EP_FLASH_BOUNDS_ERROR Image address 0x08010000 is outside the configured Flash banks\n";
        memory.monitor = (command) => {
            assert.match(command, /proc _ep_flash_check/);
            assert.match(command, /\{134217728 \d+\}/);
            return guardReply;
        };
        const writesBeforeGuard = memory.writes.length;
        await assert.rejects(adapter.debugImages.download(), /0x08010000/);
        assert.strictEqual(memory.writes.length, writesBeforeGuard, "a rejected monitor preflight sends no writes");
        guardReply = "EP_FLASH_BOUNDS_OK\n";
        assert.strictEqual((await adapter.debugImages.download()).firmware, "programmed");
        assert(
            memory.writes.length > writesBeforeGuard,
            "GDB downloads the verified snapshot after preflight succeeds"
        );
        const count = memory.writes.length;
        adapter.config.attach = true;
        await adapter.debugImages.download();
        assert.strictEqual(memory.writes.length, count, "attach performs no remote writes");
        console.log(
            "ARM GDB: ELF/HEX/BIN relocation, duplicate image expressions, assignment identity and primary RTOS typed layouts passed against memory-only RSP"
        );
        passed = true;
    } catch (error) {
        fs.writeFileSync(
            path.join(root, "debug-images-native.log"),
            diagnostics.join("") + "\n" + memory.packets.join("\n") + "\n" + error.stack
        );
        console.error("ARM image fixtures and failure log:", root);
        throw error;
    } finally {
        const closed =
            mi.process && mi.process.exitCode === null
                ? new Promise((resolve) => mi.process.once("close", resolve))
                : Promise.resolve();
        await mi.stop();
        await closed;
        await memory.stop();
        assert(root.startsWith(outputRoot + path.sep));
        if (passed) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
