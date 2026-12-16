"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { normalizeDebugImages, DebugImages, HOOKS, address } = require("../src/services/debugImages");
const { validateDebugConfiguration } = require("../src/services/debugConfiguration");
const { EmberDebugSession } = require("../src/debug/session");
const { quote } = require("../src/debug/mi");
const { buildDownloadBoostCommand, DOWNLOAD_CLOCK_RESTORE } = require("../src/hardware/openocdFlash");
const { MAX_ELF_BYTES } = require("../src/elfFile");
const { EM_RISCV, EM_XTENSA } = require("../src/elfFormat");
const { scenario } = require("./helpers/scenario");
const { buildElf32 } = require("./helpers/elf-fixture");

const SECTION_REPORTS = {
    unchanged: [
        ["Section .isr_vector, range 0x8000000 -- 0x8000188: ", "~"],
        ["matched.\n", "~"],
        ["Section .text, range 0x8000190 -- 0x800a000: ", "~"],
        ["matched.\n", "~"]
    ],
    changed: [
        ["Section .isr_vector, range 0x8000000 -- 0x8000188: matched.\n", "~"],
        ["Section .text, range 0x8000190 -- 0x800a000: MIS-MATCHED!\n", "~"],
        ["warning: One or more sections of the target image does not match the loaded file\n", "&"]
    ],
    // An unrecognized result line, or output with no result lines at all (for example a localized GDB).
    unknown: [
        ["Section .isr_vector, range 0x8000000 -- 0x8000188: matched.\n", "~"],
        ["Section .text, range 0x8000190 -- 0x800a000: unreadable\n", "~"]
    ],
    localized: [["Abschnitt .text, Bereich 0x8000190 -- 0x800a000: passt.\n", "~"]]
};

class ImageMi extends EventEmitter {
    constructor() {
        super();
        this.commands = [];
        this.closed = false;
    }
    start() {
        this.started = true;
    }
    async stop() {
        this.stopped = true;
    }
    async command(command, timeout) {
        this.commands.push({ command, timeout });
        if (this.fail && command.includes(this.fail)) throw new Error("fixture failure");
        const execFile = /^-file-exec-(?:file|and-symbols) (.+)$/.exec(command);
        if (execFile) this.executable = JSON.parse(execFile[1]);
        const consoleInput = /^-interpreter-exec console (.+)$/.exec(command);
        const execHook = consoleInput && /^exec-file (.+)$/.exec(JSON.parse(consoleInput[1]));
        if (execHook) this.executable = JSON.parse(execHook[1]);
        if (command === "-list-thread-groups") return { groups: [{ id: "i1", executable: this.executable }] };
        // GDB streams each compare-sections result in two console records, as printf_filtered does.
        if (command.includes("compare-sections")) {
            const verdict = this.imageVerdicts?.length ? this.imageVerdicts.shift() : this.imageVerdict;
            for (const [text, kind] of SECTION_REPORTS[verdict] || []) this.emit("output", text, kind);
        }
        // OpenOCD forwards echo output of a monitor command to GDB's target stream.
        if (command.includes("_ep_download_base [_ep_flash_boost"))
            for (const line of this.boostReply || []) this.emit("output", line + "\n", "@");
        if (command.includes(DOWNLOAD_CLOCK_RESTORE)) this.emit("output", "EP_DOWNLOAD_RESTORED\n", "@");
        if (command.includes("proc _ep_flash_check") && this.boundsReply)
            this.emit("output", this.boundsReply + "\n", "@");
        if (command === "-thread-info") return { threads: [{ id: "1" }], "current-thread-id": "1" };
        return {};
    }
}

function session(config) {
    const mi = new ImageMi();
    const adapter = new EmberDebugSession({ mi });
    adapter.setRunAsServer(true);
    const events = [];
    adapter.sendEvent = (event) => events.push(event);
    adapter.config = config;
    return { mi, adapter, events };
}
const consoleCommand = (command) => `-interpreter-exec console ${quote(command)}`;

(async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ember-images-")));
    try {
        const primary = path.join(root, "primary.elf");
        const secondary = path.join(root, "second image.elf");
        const hex = path.join(root, "flash.hex");
        const bin = path.join(root, "data.bin");
        for (const file of [primary, secondary, hex, bin]) fs.writeFileSync(file, "fixture");
        const elf = buildElf32({
            sections: [{ name: ".text", addr: 0x20000000, flags: 6, offset: 96, size: 4 }],
            programHeaders: [{ offset: 96, vaddr: 0x20000000, filesz: 4 }]
        });
        fs.writeFileSync(primary, elf);
        fs.writeFileSync(secondary, elf);
        fs.writeFileSync(hex, ":00000001FF\n");
        const badElf = path.join(root, "bad.elf");
        for (const [offset, value, width] of [
            [18, 62, 2],
            [28, 500, 4],
            [44, 5000, 2],
            [56, 4000, 4]
        ]) {
            const bytes = Buffer.from(elf);
            if (width === 2) bytes.writeUInt16LE(value, offset);
            else bytes.writeUInt32LE(value, offset);
            fs.writeFileSync(badElf, bytes);
            assert.throws(() => normalizeDebugImages({ loadFiles: [badElf] }, root));
        }
        fs.writeFileSync(badElf, elf);
        for (const offset of ["-0x20000001", "0xe0000000"])
            assert.throws(
                () => normalizeDebugImages({ loadFiles: [{ file: badElf, offset }] }, root),
                /32-bit address range/
            );
        const hexRecord = (type, data = [], address = 0) => {
            const bytes = Buffer.from([data.length, address >> 8, address & 255, type, ...data]);
            const checksum = -bytes.reduce((sum, byte) => sum + byte, 0) & 255;
            return ":" + bytes.toString("hex") + checksum.toString(16).padStart(2, "0");
        };
        const validHex = [
            hexRecord(2, [0, 1]),
            hexRecord(0, [1, 2]),
            hexRecord(4, [0x20, 0]),
            hexRecord(0, [3, 4]),
            hexRecord(3, [0, 0, 0, 0]),
            hexRecord(5, [8, 0, 0, 0]),
            hexRecord(1)
        ].join("\n");
        fs.writeFileSync(hex, validHex);
        assert(normalizeDebugImages({ loadFiles: [hex] }, root).loadFiles.length);
        assert.throws(
            () => normalizeDebugImages({ loadFiles: [{ file: hex, offset: "-0x100" }] }, root),
            /32-bit address range/
        );
        fs.writeFileSync(hex, [hexRecord(4, [255, 255]), hexRecord(0, [1, 2], 65535), hexRecord(1)].join("\n"));
        assert.throws(() => normalizeDebugImages({ loadFiles: [hex] }, root), /32-bit address range/);
        fs.writeFileSync(hex, hexRecord(6));
        assert.throws(() => normalizeDebugImages({ loadFiles: [hex] }, root), /record type/);
        fs.writeFileSync(hex, ":00000001FF\n");
        const defaults = { executable: primary, gdbPath: "gdb", gdbTarget: "127.0.0.1:3333", runToEntryPoint: "" };
        assert.deepStrictEqual(normalizeDebugImages({}, root), {});
        const normalized = normalizeDebugImages(
            {
                symbolFiles: [
                    "primary.elf",
                    { file: "second image.elf", offset: -4096, sections: [{ name: ".data", address: "0x20000000" }] }
                ],
                loadFiles: [{ file: "data.bin", address: 0x20000000 }],
                preLaunchCommands: ["monitor reset halt"]
            },
            root
        );
        assert.strictEqual(normalized.symbolFiles[0].file, primary);
        assert.strictEqual(normalized.symbolFiles[1].offset, "-0x1000");
        assert.strictEqual(normalized.loadFiles[0].format, "bin");
        assert.strictEqual(normalized.loadFiles[0].address, "0x20000000");
        assert.deepStrictEqual(normalizeDebugImages({ symbolFiles: [], loadFiles: [] }, root), {
            symbolFiles: [],
            loadFiles: []
        });
        for (const invalid of [null, {}, "files", Array(33).fill(primary), [{ file: root }], [{ file: "missing" }]])
            assert.throws(() => normalizeDebugImages({ symbolFiles: invalid }, root));
        for (const invalid of [
            { symbolFiles: [primary, primary] },
            { symbolFiles: [{ file: primary, unknown: true }] },
            { symbolFiles: [{ file: primary, sections: [{ name: ".x;quit", address: 0 }] }] },
            {
                symbolFiles: [
                    {
                        file: primary,
                        sections: [
                            { name: ".data", address: 0 },
                            { name: ".data", address: 1 }
                        ]
                    }
                ]
            },
            { symbolFiles: [{ file: primary, textaddress: "&function" }] },
            { symbolFiles: [{ file: primary, sections: "sections" }] },
            { loadFiles: [bin] },
            { loadFiles: [{ file: bin, address: 0xffffffff }] },
            { loadFiles: [{ file: bin, address: 0, offset: 0 }] },
            { loadFiles: [{ file: primary, address: 0 }] },
            { loadFiles: [{ file: bin, format: "binary", address: 0 }] },
            { loadFiles: [{ file: primary, offset: "0x10; quit" }] }
        ])
            assert.throws(() => normalizeDebugImages(invalid, root));
        assert.throws(() => normalizeDebugImages({ loadFiles: [{ file: bin, format: "elf" }] }, root), /Truncated|ELF/);
        for (const bad of [
            ":00000001FE",
            ":0100000011EF",
            ":00000001FF\n:00000001FF",
            ":02000004FFFFFC\n:02FFFF001122CD\n:00000001FF",
            ":01",
            "fixture"
        ]) {
            fs.writeFileSync(hex, bad);
            assert.throws(() => normalizeDebugImages({ loadFiles: [hex] }, root));
        }
        fs.writeFileSync(hex, ":00000001FF\n");
        for (const hook of HOOKS) {
            for (const invalid of ["monitor halt", [""], ["echo a\necho b"], [1], Array(65).fill("echo x")])
                assert.throws(() => normalizeDebugImages({ [hook]: invalid }, root), new RegExp(hook));
        }
        for (const invalid of [null, {}, "NaN", -1, 0x100000000, 1.5, "0x", "0x10\n"])
            assert.throws(() => address(invalid));
        assert.strictEqual(address("-0xffffffff", true), "-0xffffffff");
        assert.throws(() => address(-0x100000000, true));
        const folder = { uri: { fsPath: root } };
        assert.strictEqual(
            validateDebugConfiguration({ request: "launch", symbolFiles: ["primary.elf"] }, folder).symbolFiles[0].file,
            primary
        );
        assert(
            !(
                "__emberprobeStartupTrace" in
                validateDebugConfiguration({ request: "launch", __emberprobeStartupTrace: { startedAt: 1 } }, folder)
            ),
            "launch.json cannot supply the extension's startup trace"
        );
        assert(
            !(
                "__emberprobeDownloadSpeedKhz" in
                validateDebugConfiguration({ request: "launch", __emberprobeDownloadSpeedKhz: 1 }, folder)
            ),
            "launch.json cannot supply the download clock"
        );
        for (const internal of [
            "__emberprobeBackendKind",
            "__emberprobeExplicitDownloadSpeed",
            "__emberprobeFlashBounds"
        ]) {
            assert(
                !(internal in validateDebugConfiguration({ request: "launch", [internal]: "tcp" }, folder)),
                `launch.json cannot supply ${internal}`
            );
        }

        for (const attach of [false, true]) {
            const { adapter, mi, events } = session({});
            await adapter.handle(attach ? "attach" : "launch", {
                ...defaults,
                preLaunchCommands: ["echo pre-launch"],
                postLaunchCommands: ["echo post-launch"],
                preAttachCommands: ["echo pre-attach"],
                postAttachCommands: ["echo post-attach"],
                preResetCommands: ["echo pre-reset"],
                postResetCommands: ["echo post-reset"]
            });
            const commands = mi.commands.map((item) => item.command);
            const prefix = attach ? "attach" : "launch";
            assert(
                commands.indexOf(consoleCommand(`echo pre-${prefix}`)) >
                    commands.indexOf("-target-select extended-remote 127.0.0.1:3333")
            );
            assert(
                commands.indexOf(consoleCommand(`echo pre-${prefix}`)) <
                    commands.indexOf(consoleCommand(attach ? "monitor halt" : "monitor reset halt"))
            );
            assert(
                commands.indexOf(consoleCommand(`echo post-${prefix}`)) >
                    commands.indexOf(consoleCommand(attach ? "monitor halt" : "monitor reset halt"))
            );
            assert.strictEqual(commands.includes("-target-download"), !attach);
            assert(!commands.includes(consoleCommand(`echo pre-${attach ? "launch" : "attach"}`)));
            assert(
                events.some((event) => event.body?.output?.includes(attach ? "preAttachCommands" : "preLaunchCommands"))
            );
            await adapter.handle("restart", {});
            const reset = mi.commands.slice(commands.length).map((item) => item.command);
            assert(
                reset.indexOf(consoleCommand("echo pre-reset")) < reset.indexOf(consoleCommand("monitor reset halt"))
            );
            assert(
                reset.indexOf(consoleCommand("echo post-reset")) > reset.indexOf(consoleCommand("monitor reset halt"))
            );
            assert(!reset.some((command) => command.includes("download") || command.includes('"load ')));
        }
        {
            const resets = (commands) => commands.filter((command) => command === consoleCommand("monitor reset halt"));
            const launch = async (verdict, extra = {}) => {
                const { adapter, mi, events } = session({});
                mi.imageVerdict = verdict;
                await adapter.handle("launch", { ...defaults, performanceTrace: true, ...extra });
                const output = events.map((event) => event.body?.output || "").join("");
                const loaded = events.filter((event) => event.event === "emberprobe.firmwareLoaded");
                return { adapter, mi, commands: mi.commands.map((item) => item.command), output, loaded };
            };
            const { size, mtimeMs } = fs.statSync(primary);
            await scenario("Download identical firmware and reset again before starting debug", async () => {
                const unchanged = await launch("unchanged", {
                    __emberprobeStartupTrace: {
                        startedAt: Date.now() - 5000,
                        phases: { tools: 1, openocd: 2, warmup: 3, prepare: -1, preflight: 3.5, server: 4, extra: 9 },
                        gdbWarmup: { state: "ready", durationMs: 5300, executable: primary }
                    }
                });
                assert(!unchanged.commands.includes(consoleCommand("compare-sections")));
                assert(unchanged.commands.includes("-target-download"));
                assert.strictEqual(resets(unchanged.commands).length, 2);
                assert(!unchanged.output.includes("download skipped"));
                assert(!unchanged.output.includes("matched."), "per-section results stay out of the console");
                const trace = JSON.parse(
                    unchanged.output.match(/\[EmberProbe performance\] (\{"command":"launch".*\})\n/)[1]
                );
                assert.strictEqual(trace.firmware, "programmed");
                assert(Number.isInteger(trace.totalMs));
                for (const phase of ["gdbStart", "gdbSetup", "symbols", "connect", "preHooks", "reset", "download"])
                    assert(Number.isInteger(trace.phases[phase]), phase);
                assert(Number.isInteger(trace.phases.postDownloadReset));
                // Extension-side phases arrive through the launch arguments; only known non-negative integers pass.
                assert.deepStrictEqual(trace.startup, { tools: 1, openocd: 2, warmup: 3, server: 4 });
                assert.strictEqual(trace.startupMs, 10);
                assert.deepStrictEqual(trace.gdbWarmup, { state: "ready", durationMs: 5300 });
                assert(!unchanged.output.includes(primary), "the trace carries no paths");
                // The extension's firmware record follows the launch: a programmed image carries the stamp of the
                // executable GDB read, so the record can tell it from a later rebuild.
                assert.deepStrictEqual(
                    unchanged.loaded.map((event) => event.body),
                    [{ image: "executable", firmware: "programmed", size, mtimeMs }]
                );
            });
            // All target contents use the normal download and second reset without a pre-check.
            for (const verdict of ["changed", "unknown", "localized", undefined]) {
                const changed = await launch(verdict);
                assert(changed.commands.includes("-target-download"));
                assert.strictEqual(resets(changed.commands).length, 2);
                assert(changed.output.includes('"firmware":"programmed"'));
                assert(Number.isInteger(JSON.parse(changed.output.match(/"phases":(\{[^}]*\})/)[1]).postDownloadReset));
                assert.deepStrictEqual(
                    changed.loaded.map((event) => event.body),
                    [{ image: "executable", firmware: "programmed", size, mtimeMs }]
                );
            }
            {
                // A rebuild while GDB downloads leaves no stamp: the target holds an unidentified version.
                const rebuilt = session({});
                rebuilt.mi.imageVerdict = "changed";
                const command = rebuilt.mi.command.bind(rebuilt.mi);
                rebuilt.mi.command = async (text, timeout) => {
                    if (text === "-target-download") fs.writeFileSync(primary, Buffer.concat([elf, Buffer.alloc(4)]));
                    return command(text, timeout);
                };
                try {
                    await rebuilt.adapter.handle("launch", { ...defaults });
                } finally {
                    fs.writeFileSync(primary, elf);
                }
                assert.deepStrictEqual(
                    rebuilt.events.filter((event) => event.event === "emberprobe.firmwareLoaded").map((e) => e.body),
                    [{ image: "executable", firmware: "programmed" }]
                );
            }
            // Custom load images are not the executable; attach programs nothing and reports nothing.
            const custom = await launch("changed", { loadFiles: [{ file: bin, address: "0x20000000" }] });
            assert.deepStrictEqual(
                custom.loaded.map((event) => event.body),
                [{ image: "custom", firmware: "programmed" }]
            );
            const attached = session({});
            await attached.adapter.handle("attach", { ...defaults });
            assert(!attached.events.some((event) => event.event === "emberprobe.firmwareLoaded"));
            // The default clock needs no CRC check; download errors still propagate.
            const failed = session({ ...defaults });
            failed.mi.fail = "compare-sections";
            assert.strictEqual((await failed.adapter.debugImages.download()).firmware, "programmed");
            assert(failed.mi.commands.some((item) => item.command === "-target-download"));
            failed.mi.fail = "-target-download";
            failed.mi.closed = true;
            await assert.rejects(failed.adapter.debugImages.download(), /fixture failure/);
            const silent = session({ ...defaults });
            await silent.adapter.handle("launch", { ...defaults });
            assert(!silent.events.some((event) => event.body?.output?.includes("[EmberProbe performance]")));
            {
                // Every image downloads at the raised programming clock, is checked once by CRC and the
                // script clock is restored before the second reset.
                const boost = consoleCommand(`monitor ${buildDownloadBoostCommand(15000)}`);
                const restore = consoleCommand(`monitor ${DOWNLOAD_CLOCK_RESTORE}`);
                const fast = async (verdicts, reply, extra = {}) => {
                    const { adapter, mi, events } = session({});
                    mi.imageVerdicts = verdicts;
                    mi.boostReply = reply;
                    if (extra.failCompare) mi.fail = "compare-sections";
                    const command = mi.command.bind(mi);
                    mi.command = async (text, timeout) => {
                        if (text === "-target-download" && extra.failFirstDownload) {
                            extra.failFirstDownload = false;
                            await command(text, timeout);
                            throw new Error("download failed at the raised clock");
                        }
                        return command(text, timeout);
                    };
                    await adapter.handle("launch", {
                        ...defaults,
                        performanceTrace: true,
                        __emberprobeDownloadSpeedKhz: 15000,
                        ...extra.args
                    });
                    const output = events.map((event) => event.body?.output || "").join("");
                    const trace = JSON.parse(
                        output.match(/\[EmberProbe performance\] (\{"command":"launch".*\})\n/)[1]
                    );
                    return { commands: mi.commands.map((item) => item.command), trace };
                };
                const accepted = ["EP_FLASH_SPEED=12000", "EP_DOWNLOAD_BASE=4000"];
                const ok = await fast(["unchanged"], accepted);
                const order = [boost, "-target-download", consoleCommand("compare-sections"), restore].map(
                    (command, index, all) =>
                        ok.commands.indexOf(command, index ? ok.commands.indexOf(all[index - 1]) + 1 : 0)
                );
                assert(
                    order.every((position, index) => position >= 0 && (!index || position > order[index - 1])),
                    "boost order"
                );
                assert(ok.commands.lastIndexOf(consoleCommand("monitor reset halt")) > ok.commands.indexOf(restore));
                assert.strictEqual(ok.commands.filter((command) => command === "-target-download").length, 1);
                assert.strictEqual(ok.trace.downloadClockKhz, 12000);
                assert.strictEqual(ok.trace.speedFallback, false);
                assert.strictEqual(ok.trace.firmware, "programmed");
                assert.strictEqual(ok.commands.filter((command) => command.includes("compare-sections")).length, 1);

                // A CRC mismatch after the fast write restores the clock, resets and downloads once more.
                const retried = await fast(["changed"], accepted);
                assert.strictEqual(retried.commands.filter((command) => command === "-target-download").length, 2);
                const second = retried.commands.lastIndexOf("-target-download");
                assert(retried.commands.indexOf(restore) < second);
                assert(retried.commands.slice(0, second).includes(consoleCommand("monitor reset halt")));
                assert.strictEqual(retried.trace.speedFallback, true);

                // So does a download that fails at the raised clock.
                const failed = await fast(["changed"], accepted, { failFirstDownload: true });
                assert.strictEqual(failed.commands.filter((command) => command === "-target-download").length, 2);
                assert.strictEqual(failed.trace.speedFallback, true);

                // OpenOCD refusing the raise (JTAG, non Cortex-M, CPUID mismatch) downloads as before.
                const refused = await fast(["changed"], ["EP_DOWNLOAD_BASE=0"]);
                assert(refused.commands.includes(boost));
                assert(!refused.commands.includes(restore));
                assert.strictEqual(
                    refused.commands.filter((command) => command.includes("compare-sections")).length,
                    0
                );
                assert(!("downloadClockKhz" in refused.trace));
                // An unrecognized or failed post-write check also triggers the single slow retry.
                for (const verdict of ["unknown", "localized", undefined]) {
                    const unverified = await fast([verdict], accepted);
                    assert(unverified.commands.includes(boost));
                    assert.strictEqual(
                        unverified.commands.filter((command) => command === "-target-download").length,
                        2
                    );
                    assert.strictEqual(unverified.trace.speedFallback, true);
                }
                const compareFailed = await fast([], accepted, { failCompare: true });
                assert.strictEqual(compareFailed.trace.speedFallback, true);
                const unset = await fast(["changed"], accepted, { args: { __emberprobeDownloadSpeedKhz: undefined } });
                assert(!unset.commands.some((command) => command.includes("_ep_flash_boost")));
                assert.throws(() => buildDownloadBoostCommand(-5), { code: "ADAPTER_SPEED_INVALID" });
                // An out-of-range clock never fails the launch; it only skips the raise.
                const huge = await fast(["changed"], accepted, { args: { __emberprobeDownloadSpeedKhz: 2 ** 40 } });
                assert(!huge.commands.some((command) => command.includes("_ep_flash_boost")));
                assert.strictEqual(huge.trace.firmware, "programmed");
                // TCP backends get a wider download timeout budget without altering USB behavior.
                const tcp = session({ ...defaults, __emberprobeBackendKind: "tcp" });
                assert.strictEqual(tcp.adapter.debugImages.downloadTimeoutMs(), 120000);
                assert.strictEqual(silent.adapter.debugImages.downloadTimeoutMs(), 60000);
            }
        }
        const multi = session({
            ...defaults,
            ...normalizeDebugImages(
                {
                    symbolFiles: [
                        { file: primary, offset: "0x1000" },
                        {
                            file: secondary,
                            textaddress: "0x8008000",
                            sections: [{ name: ".data", address: "0x20000000" }]
                        }
                    ],
                    loadFiles: [{ file: primary, offset: "0x1000" }, hex, { file: bin, address: "0x20008000" }]
                },
                root
            )
        });
        const images = new DebugImages(multi.adapter);
        await images.symbols();
        assert.strictEqual(multi.adapter.config.primarySymbolFile, primary);
        assert(
            multi.mi.commands.some((item) => item.command.includes("symbol-file") && item.command.includes("-o 0x1000"))
        );
        assert(
            multi.mi.commands.some(
                (item) => item.command.includes("add-symbol-file") && item.command.includes(" -s .data 0x20000000")
            )
        );
        await images.download();
        assert.strictEqual(multi.mi.commands.filter((item) => item.command.includes('console "load')).length, 3);
        assert(
            multi.mi.commands
                .filter((item) => item.command.includes('console "load'))
                .every((item) => item.timeout === 60000)
        );
        assert.strictEqual(multi.mi.commands.filter((item) => item.command === "-file-symbol-file").length, 2);
        assert(multi.mi.commands.some((item) => item.command === "-gdb-set gnutarget auto"));
        multi.mi.fail = "load";
        await assert.rejects(images.download(), /fixture failure/);
        multi.adapter.config.loadFiles = [
            normalizeDebugImages({ loadFiles: [{ file: bin, address: 0 }] }, root).loadFiles[0]
        ];
        await assert.rejects(images.download(), /fixture failure/);
        assert.strictEqual(multi.mi.commands.at(-1).command, "-gdb-set gnutarget auto");
        multi.adapter.config.attach = true;
        const before = multi.mi.commands.length;
        await images.download();
        assert.strictEqual(multi.mi.commands.length, before);
        const empty = session({ ...defaults, symbolFiles: [], loadFiles: [] });
        await empty.adapter.debugImages.symbols();
        await empty.adapter.debugImages.download();
        assert.strictEqual(empty.mi.commands.length, 2);
        assert.strictEqual(empty.adapter.config.primarySymbolFile, null);
        const rtosImages = session({
            ...defaults,
            rtos: "FreeRTOS",
            symbolFiles: [{ file: primary }, { file: secondary }],
            primarySymbolFile: primary
        });
        rtosImages.adapter.rtosAware = true;
        let rtosEntries = [
            {
                image: primary.replace(/\\/g, "/"),
                name: "pxCurrentTCB",
                expression: "pxCurrentTCB",
                symbolAddress: "0x20000000"
            }
        ];
        rtosImages.adapter.symbolDirectory.load = async (options) => {
            assert(options.symbolSetup);
            return rtosEntries;
        };
        rtosImages.mi.command = async () => ({ value: "536870912" });
        await rtosImages.adapter.debugImages.verifyRtosPrimary();
        rtosImages.mi.command = async () => ({ value: "536875008" });
        await assert.rejects(rtosImages.adapter.debugImages.verifyRtosPrimary(), /does not select the primary/);
        rtosEntries = [];
        await assert.rejects(rtosImages.adapter.debugImages.verifyRtosPrimary(), /missing an unambiguous/);
        rtosImages.adapter.config.rtos = "auto";
        await rtosImages.adapter.debugImages.verifyRtosPrimary();

        await scenario("Check all download ranges before GDB sends a write", async () => {
            const file = path.join(root, "checked.elf");
            const start = 0x08000000;
            fs.writeFileSync(
                file,
                buildElf32({
                    sections: [{ name: ".text", flags: 6, offset: 96, addr: start, size: 4 }],
                    programHeaders: [{ offset: 96, vaddr: start, paddr: start, filesz: 4 }]
                })
            );
            const denied = session({
                executable: file,
                __emberprobeFlashBounds: true,
                loadFiles: [
                    { file, format: "elf" },
                    { file: bin, format: "bin", address: "0x08010000" }
                ]
            });
            denied.mi.boundsReply =
                "EP_FLASH_BOUNDS_ERROR Image address 0x08010000 is outside the configured Flash banks";
            await assert.rejects(denied.adapter.debugImages.download(), /08010000/);
            assert.strictEqual(denied.mi.commands.length, 1);
            assert.match(denied.mi.commands[0].command, /134283264 134283271/);

            const allowed = session({ executable: file, __emberprobeFlashBounds: true });
            allowed.mi.boundsReply = "EP_FLASH_BOUNDS_OK";
            assert.deepStrictEqual(await allowed.adapter.debugImages.download(), { firmware: "programmed" });
            const commands = allowed.mi.commands.map(({ command }) => command);
            assert.match(commands[0], /proc _ep_flash_check/);
            assert.match(commands[1], /-file-exec-file.*image-0\.elf/);
            assert.strictEqual(commands[2], "-target-download");
            assert.match(commands[3], /-file-exec-file.*checked\.elf/);
        });

        await scenario(
            "Reject ambiguous segment mappings before ordinary default or explicit ELF downloads",
            async () => {
                const file = path.join(root, "ambiguous.elf");
                const start = 0x08000000;
                fs.writeFileSync(
                    file,
                    buildElf32({
                        sections: [{ name: ".text", flags: 6, offset: 160, addr: start, size: 4 }],
                        programHeaders: [
                            { offset: 160, vaddr: start, paddr: start, filesz: 4 },
                            { offset: 160, vaddr: start, paddr: start + 0x1000, filesz: 4 }
                        ]
                    })
                );
                for (const loadFiles of [undefined, [{ file, format: "elf" }]]) {
                    const fixture = session({ executable: file, loadFiles });
                    await assert.rejects(fixture.adapter.debugImages.download(), /unambiguous load address/);
                    assert.deepStrictEqual(fixture.mi.commands, []);
                }
                const unsupported = path.join(root, "x86.elf");
                fs.writeFileSync(unsupported, buildElf32({ machine: 0x03 }));
                const passthrough = session({ executable: unsupported });
                await passthrough.adapter.debugImages.download();
                assert.deepStrictEqual(
                    passthrough.mi.commands.map(({ command }) => command),
                    ["-target-download"]
                );

                for (const [label, machine, base] of [
                    ["riscv", EM_RISCV, 0x00000000],
                    ["xtensa", EM_XTENSA, 0x40080000]
                ]) {
                    const archElf = path.join(root, `${label}.elf`);
                    fs.writeFileSync(
                        archElf,
                        buildElf32({
                            machine,
                            sections: [{ name: ".text", flags: 6, offset: 128, addr: base, size: 4 }],
                            programHeaders: [{ offset: 128, vaddr: base, paddr: base, filesz: 4 }]
                        })
                    );
                    assert.strictEqual(normalizeDebugImages({ loadFiles: [archElf] }, root).loadFiles.length, 1);
                    const ok = session({ executable: archElf });
                    await ok.adapter.debugImages.download();
                    const commands = ok.mi.commands.map(({ command }) => command);
                    assert.strictEqual(commands.length, 3);
                    assert.match(commands[0], /-file-exec-file.*image-0\.elf/);
                    assert.strictEqual(commands[1], "-target-download");
                    assert.match(commands[2], new RegExp(`-file-exec-file.*${label}\\.elf`));

                    const badArchElf = path.join(root, `${label}-ambiguous.elf`);
                    fs.writeFileSync(
                        badArchElf,
                        buildElf32({
                            machine,
                            sections: [{ name: ".text", flags: 6, offset: 160, addr: base, size: 4 }],
                            programHeaders: [
                                { offset: 160, vaddr: base, paddr: base, filesz: 4 },
                                { offset: 160, vaddr: base, paddr: base + 0x1000, filesz: 4 }
                            ]
                        })
                    );
                    const rejected = session({ executable: badArchElf });
                    await assert.rejects(rejected.adapter.debugImages.download(), /unambiguous load address/);
                    assert.deepStrictEqual(rejected.mi.commands, []);
                }
            }
        );

        await scenario("Abort before GDB download when a rebuild truncates the open executable header", async () => {
            const file = path.join(root, "rebuilding-header.elf");
            fs.copyFileSync(primary, file);
            const stamp = fs.statSync(file);
            const fixture = session({ executable: file });
            const read = fs.readSync;
            try {
                fs.readSync = (...args) => {
                    fs.truncateSync(file, 8);
                    return read(...args);
                };
                await assert.rejects(fixture.adapter.debugImages.download(stamp), /Truncated executable header/);
            } finally {
                fs.readSync = read;
            }
            assert.deepStrictEqual(fixture.mi.commands, []);
            await assert.rejects(fixture.adapter.debugImages.download(), /Truncated ELF header/);
            assert.deepStrictEqual(fixture.mi.commands, []);
        });

        await scenario("Use one ELF snapshot for planning and segment copying", async () => {
            const file = path.join(root, "rebuilding.elf");
            const start = 0x08000000;
            const firmware = (offset, data) =>
                buildElf32({
                    sections: [{ name: ".text", flags: 6, offset, addr: start, data, size: 4 }],
                    programHeaders: [{ offset, vaddr: start, filesz: data.length, flags: 5 }]
                });
            const initial = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
            const rebuilt = Buffer.from([9, 10, 11, 12, 13, 14, 15, 16]);
            fs.writeFileSync(file, firmware(128, initial));
            const stamp = fs.statSync(file);
            const createDirectory = fs.promises.mkdtemp;
            fs.promises.mkdtemp = async (...args) => {
                const directory = await createDirectory(...args);
                fs.writeFileSync(file, firmware(160, rebuilt));
                return directory;
            };
            try {
                const stale = session({ executable: file });
                await assert.rejects(stale.adapter.debugImages.download(stamp), /ELF changed after GDB opened it/);
                assert.deepStrictEqual(stale.mi.commands, []);

                const current = session({ executable: file, loadFiles: [{ file, format: "elf" }] });
                const command = current.mi.command.bind(current.mi);
                let payload;
                current.mi.command = async (text, timeout) => {
                    const match = text.match(/load \\"(.+load-0\.elf)\\"/);
                    if (match) {
                        const loadFile = fs.readFileSync(match[1]);
                        const segmentOffset = loadFile.readUInt32LE(loadFile.readUInt32LE(28) + 4);
                        payload = loadFile.subarray(segmentOffset, segmentOffset + rebuilt.length);
                    }
                    return command(text, timeout);
                };
                await current.adapter.debugImages.download();
                assert.deepStrictEqual(payload, rebuilt);
            } finally {
                fs.promises.mkdtemp = createDirectory;
            }
        });

        await scenario("Use the executable selected by a launch hook for the bounds check and restore", async () => {
            const file = path.join(root, "alternate firmware.elf");
            const start = 0x08010000;
            fs.writeFileSync(
                file,
                buildElf32({
                    sections: [{ name: ".text", flags: 6, addr: start, offset: 128, size: 4 }],
                    programHeaders: [{ offset: 128, vaddr: start, paddr: start, filesz: 4 }]
                })
            );
            const selected = file.replace(/\\/g, "/");
            const { adapter, mi, events } = session({});
            mi.boundsReply = "EP_FLASH_BOUNDS_OK";
            await adapter.handle("launch", {
                ...defaults,
                __emberprobeFlashBounds: true,
                preLaunchCommands: [`exec-file ${quote(selected)}`]
            });
            const guard = mi.commands.find(({ command }) => command.includes("proc _ep_flash_check"));
            assert.match(guard.command, new RegExp(`\\{${start} ${start + 4}\\}`));
            const download = mi.commands.findIndex(({ command }) => command === "-target-download");
            assert.strictEqual(mi.commands[download + 1].command, `-file-exec-file ${quote(selected)}`);
            assert.deepStrictEqual(events.find(({ event }) => event === "emberprobe.firmwareLoaded").body, {
                image: "custom",
                firmware: "programmed"
            });
        });

        await scenario(
            "Pass large ordinary ELF images to GDB while preserving the bounds-check snapshot limit",
            async () => {
                const file = path.join(root, "large.elf");
                fs.copyFileSync(primary, file);
                fs.truncateSync(file, MAX_ELF_BYTES + 1);
                const direct = session({ executable: file });
                assert.deepStrictEqual(await direct.adapter.debugImages.download(fs.statSync(file)), {
                    firmware: "programmed"
                });
                assert.deepStrictEqual(
                    direct.mi.commands.map(({ command }) => command),
                    ["-target-download"]
                );

                const guarded = session({ executable: file, __emberprobeFlashBounds: true });
                await assert.rejects(guarded.adapter.debugImages.download(), { code: "ELF_TOO_LARGE" });
                assert.deepStrictEqual(guarded.mi.commands, []);
            }
        );

        const failed = session({});
        failed.mi.fail = "bad-hook";
        const response = new Promise((resolve) => {
            failed.adapter.sendErrorResponse = () => resolve();
        });
        failed.adapter.dispatchRequest({
            seq: 1,
            type: "request",
            command: "launch",
            arguments: { ...defaults, preLaunchCommands: ["bad-hook"] }
        });
        await response;
        await failed.adapter.queue;
        assert(
            failed.mi.stopped && failed.adapter.ended,
            "hook failures close GDB through the DAP launch failure path"
        );
        await assert.rejects(failed.adapter.debugImages.hooks("preLaunchCommands"), /preLaunchCommands failed/);
        const invalid = session({});
        await assert.rejects(invalid.adapter.handle("launch", { ...defaults, loadFiles: [bin] }), /explicit address/);
        assert(!invalid.mi.started, "validation precedes starting GDB");

        await scenario(
            "Download requires explicit clock confirmation and stops on failed restore or disconnect",
            async () => {
                const makeDownloadSession = (
                    handler,
                    {
                        boostReply = "EP_DOWNLOAD_BASE=1000\nEP_FLASH_SPEED=4000\n",
                        restoreReply = "EP_DOWNLOAD_RESTORED\n"
                    } = {}
                ) => {
                    const sent = [];
                    let inCapture = false;
                    const mi = {
                        closed: false,
                        command: async (cmd) => {
                            sent.push({ cmd, captured: inCapture });
                            const response = await handler(cmd, mi);
                            if (response !== undefined) return response;
                            if (cmd.includes("_ep_flash_boost")) return boostReply;
                            if (cmd.includes(DOWNLOAD_CLOCK_RESTORE)) return restoreReply;
                            if (cmd.includes("compare-sections"))
                                return "Section .text, range 0x08000000 -- 0x08001000: matched.\n";
                            return "";
                        }
                    };
                    const images = new DebugImages({
                        config: { __emberprobeDownloadSpeedKhz: 15000 },
                        mi,
                        captureConsole: async (fn) => {
                            inCapture = true;
                            try {
                                return await fn();
                            } finally {
                                inCapture = false;
                            }
                        }
                    });
                    return { images, mi, sent };
                };

                const disconnected = makeDownloadSession(async (cmd) => {
                    if (cmd.startsWith("-target-download")) throw new Error("Remote connection closed");
                });
                await assert.rejects(disconnected.images.downloadPrepared(), /Remote connection closed/);
                assert(!disconnected.sent.some((entry) => entry.cmd.includes(DOWNLOAD_CLOCK_RESTORE)));
                assert(!disconnected.sent.some((entry) => entry.cmd.includes("monitor reset halt")));

                const unsupportedMonitor = makeDownloadSession(async (cmd) => {
                    if (cmd.startsWith("-target-download")) throw new Error("download failed");
                    if (cmd.includes(DOWNLOAD_CLOCK_RESTORE))
                        throw new Error('"monitor" command not supported by this target.');
                });
                await assert.rejects(unsupportedMonitor.images.downloadPrepared(), /download failed/);
                const restores = unsupportedMonitor.sent.filter((entry) => entry.cmd.includes(DOWNLOAD_CLOCK_RESTORE));
                assert.strictEqual(restores.length, 1);
                assert.strictEqual(restores[0].captured, true);
                assert(!unsupportedMonitor.sent.some((entry) => entry.cmd.includes("monitor reset halt")));

                const compareHandler = async (cmd) => {
                    if (cmd.includes("compare-sections")) throw new Error("Remote connection closed");
                };
                const compareDisconnected = makeDownloadSession(compareHandler);
                await assert.rejects(compareDisconnected.images.downloadPrepared(), /Remote connection closed/);
                assert.strictEqual(
                    compareDisconnected.sent.filter((entry) => entry.cmd.startsWith("-target-download")).length,
                    1
                );
                assert(!compareDisconnected.sent.some((entry) => entry.cmd.includes(DOWNLOAD_CLOCK_RESTORE)));
                assert(!compareDisconnected.sent.some((entry) => entry.cmd.includes("monitor reset halt")));

                for (const [handler, options, expected] of [
                    [
                        (cmd) => {
                            if (cmd.includes("_ep_flash_boost")) throw new Error("clock restore rejected");
                        },
                        {},
                        /clock restore rejected/
                    ],
                    [() => {}, { boostReply: "" }, { i18nKey: "dbg.downloadClockUnconfirmed" }]
                ]) {
                    const unverified = makeDownloadSession(handler, options);
                    await assert.rejects(unverified.images.downloadPrepared(), expected);
                    assert(!unverified.sent.some((entry) => entry.cmd === "-target-download"));
                }

                for (const failDownload of [false, true]) {
                    const unverified = makeDownloadSession(
                        (cmd) => {
                            if (failDownload && cmd === "-target-download") throw new Error("download failed");
                        },
                        { restoreReply: "" }
                    );
                    await assert.rejects(unverified.images.downloadPrepared(), {
                        i18nKey: "dbg.downloadClockUnconfirmed"
                    });
                    assert.strictEqual(unverified.sent.filter((entry) => entry.cmd === "-target-download").length, 1);
                    assert(!unverified.sent.some((entry) => entry.cmd.includes("monitor reset halt")));
                }
                const restoreRejected = makeDownloadSession((cmd) => {
                    if (cmd === "-target-download") throw new Error("download failed");
                    if (cmd.includes(DOWNLOAD_CLOCK_RESTORE)) throw new Error("clock restore rejected");
                });
                await assert.rejects(restoreRejected.images.downloadPrepared(), /clock restore rejected/);
                assert.strictEqual(restoreRejected.sent.filter((entry) => entry.cmd === "-target-download").length, 1);
                assert(!restoreRejected.sent.some((entry) => entry.cmd.includes("monitor reset halt")));

                let downloadAttempt = 0;
                const boostedFallback = makeDownloadSession(async (cmd) => {
                    if (cmd.startsWith("-target-download") && ++downloadAttempt === 1)
                        throw new Error("download failed");
                });
                const fallbackResult = await boostedFallback.images.downloadPrepared();
                assert.strictEqual(fallbackResult.speedFallback, true);
                assert.strictEqual(
                    boostedFallback.sent.filter((entry) => entry.cmd.includes(DOWNLOAD_CLOCK_RESTORE)).length,
                    1
                );
                assert(boostedFallback.sent.some((entry) => entry.cmd.includes("monitor reset halt")));
            }
        );

        await scenario(
            "Materialize segment-complete ELF for Keil scatter-loading launch, boost, bounds, and loadFiles",
            async () => {
                const flash = 0x08000000;
                const keilFile = path.join(root, "keil-scatter.elf");
                const payload = Buffer.from([0x11, 0x22, 0x33, 0x44, 0x01, 0x02, 0x03, 0x04]);
                fs.writeFileSync(
                    keilFile,
                    buildElf32({
                        sections: [{ name: "ER_IROM1", flags: 6, addr: flash, offset: 128, data: payload, size: 4 }],
                        programHeaders: [{ offset: 128, vaddr: flash, paddr: flash, filesz: 8, memsz: 8, flags: 5 }]
                    })
                );

                // Default launch swaps exec file to materialized PT_LOAD ELF, preserves symbols, verifies, and restores.
                const { adapter, mi } = session({});
                mi.boostReply = ["EP_FLASH_SPEED=10000", "EP_DOWNLOAD_BASE=4000"];
                mi.imageVerdicts = ["unchanged"];
                let seenTempPath = "";
                let tempExistedDuringDownload = false;
                const origCmd = mi.command.bind(mi);
                mi.command = async (text, timeout) => {
                    const match = text.match(/^-file-exec-file "(.+load-0\.elf)"$/);
                    if (match) seenTempPath = match[1];
                    if (text === "-target-download" && seenTempPath) {
                        tempExistedDuringDownload = fs.existsSync(seenTempPath);
                    }
                    return origCmd(text, timeout);
                };
                await adapter.handle("launch", {
                    ...defaults,
                    executable: keilFile,
                    __emberprobeDownloadSpeedKhz: 10000
                });
                const commands = mi.commands.map((item) => item.command);
                assert(seenTempPath, "uncovered PT_LOAD ELF must materialize a temporary load ELF");
                assert.strictEqual(tempExistedDuringDownload, true);
                assert.strictEqual(fs.existsSync(seenTempPath), false, "temporary load ELF directory is cleaned up");
                const swapIndex = commands.findIndex((cmd) => cmd.includes("load-0.elf"));
                const downloadIndex = commands.indexOf("-target-download");
                const compareIndex = commands.indexOf(consoleCommand("compare-sections"));
                const restoreExecIndex = commands.findIndex(
                    (cmd, idx) =>
                        idx > downloadIndex && cmd.startsWith("-file-exec-file") && cmd.includes("keil-scatter.elf")
                );
                assert(swapIndex >= 0 && swapIndex < downloadIndex);
                assert(downloadIndex < compareIndex && compareIndex < restoreExecIndex);
                assert.strictEqual(
                    commands.filter((cmd) => cmd.startsWith("-file-exec-and-symbols")).length,
                    1,
                    "symbols remain on the original Keil ELF"
                );

                // Flash bounds check covers the full 8-byte PT_LOAD range (not just 4-byte ER_IROM1).
                const checked = session({ executable: keilFile, __emberprobeFlashBounds: true });
                checked.mi.boundsReply = "EP_FLASH_BOUNDS_OK";
                assert.deepStrictEqual(await checked.adapter.debugImages.download(), { firmware: "programmed" });
                const checkedCmds = checked.mi.commands.map((item) => item.command);
                assert.match(checkedCmds[0], new RegExp(`\\{${flash} ${flash + 8}\\}`));
                assert.match(checkedCmds[1], /-file-exec-file.*load-0\.elf/);
                assert.strictEqual(checkedCmds[2], "-target-download");
                assert.match(checkedCmds[3], /-file-exec-file.*keil-scatter\.elf/);

                // Custom loadFiles ELF also uses the materialized PT_LOAD ELF with offset preserved.
                const custom = session({
                    ...defaults,
                    executable: keilFile,
                    loadFiles: [{ file: keilFile, format: "elf", offset: "0x1000" }]
                });
                let loadedTempPath = "";
                const customOrig = custom.mi.command.bind(custom.mi);
                custom.mi.command = async (text, timeout) => {
                    const match = text.match(/load \\"(.+load-0\.elf)\\" 0x1000/);
                    if (match) loadedTempPath = match[1];
                    return customOrig(text, timeout);
                };
                assert.deepStrictEqual(await custom.adapter.debugImages.download(), { firmware: "programmed" });
                assert(loadedTempPath, "loadFiles ELF with uncovered PT_LOAD tail loads materialized ELF with offset");
                assert.strictEqual(fs.existsSync(loadedTempPath), false, "loadFiles temporary ELF is cleaned up");

                // A secondary -file-exec-file restore error must not mask the original download error.
                const masked = session({ ...defaults, executable: keilFile });
                const maskedOrig = masked.mi.command.bind(masked.mi);
                let swapped = false;
                masked.mi.command = async (text, timeout) => {
                    if (text.includes("load-0.elf")) swapped = true;
                    if (text === "-target-download") throw new Error("primary download error");
                    if (swapped && text.startsWith("-file-exec-file") && text.includes("keil-scatter.elf"))
                        throw new Error("secondary restore error");
                    return maskedOrig(text, timeout);
                };
                await assert.rejects(masked.adapter.debugImages.download(), /primary download error/);

                // Truncating the default ELF to 0 bytes after GDB opened it must stop before -target-download.
                const truncatedFile = path.join(root, "truncated.elf");
                fs.copyFileSync(keilFile, truncatedFile);
                const stamp = fs.statSync(truncatedFile);
                fs.truncateSync(truncatedFile, 0);
                const truncated = session({ ...defaults, executable: truncatedFile });
                await assert.rejects(
                    truncated.adapter.debugImages.download({ size: stamp.size, mtimeMs: stamp.mtimeMs }),
                    /The ELF changed after GDB opened it/
                );
                assert.strictEqual(truncated.mi.commands.length, 0);
            }
        );

        console.log("Debug image validation, symbol/download lifecycle, attach protection and phased hooks passed");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
