"use strict";

const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { createLogMonitor } = require("../src/services/cubemxLog");
const { hash, preserveTextFormatting, assertUserCodePreserved } = require("../src/services/cubemxProject");
const { CubeMxService } = require("../src/services/cubemxService");
const entry = (text) => ({ bytes: Buffer.from(text), hash: hash(text) });
const parseLog = (stdout, stderr = "") => {
    const monitor = createLogMonitor();
    // Include chunk boundaries inside commands, UTF-8 and CRLF.
    const bytes = Buffer.from(stdout);
    const chunkSize = bytes.length > 65536 ? 4093 : 17;
    for (let i = 0; i < bytes.length; i += chunkSize) monitor.stdout(bytes.subarray(i, i + chunkSize));
    monitor.stderr(Buffer.from(stderr));
    return monitor.finish();
};

(async () => {
    const noise = "[INFO] loading a pack\n".repeat(60000);
    const success = "project generate\r\nGenerated code: 中文/Core/Src/main.c\r\nOK\r\nexit\r\n";
    assert(parseLog(success).confirmed);
    assert.deepStrictEqual(parseLog(success).generatedFiles, ["中文/Core/Src/main.c"]);
    // Java prints in the system code page on Windows; a GBK path reads the same once decoded.
    if (process.platform === "win32" && /^zh/i.test(Intl.DateTimeFormat().resolvedOptions().locale)) {
        const monitor = createLogMonitor();
        monitor.stdout(Buffer.from("project generate\r\nGenerated code: ", "latin1"));
        monitor.stdout(Buffer.from("d6d0cec4", "hex"));
        monitor.stdout(Buffer.from("/Core/Src/main.c\r\nOK\r\n", "latin1"));
        assert.deepStrictEqual(monitor.finish().generatedFiles, ["中文/Core/Src/main.c"]);
    }
    const earlyError = parseLog("[ERROR] failure at start\n" + noise + success);
    assert(earlyError.failureLine.includes("failure at start"));
    assert(earlyError.diagnostic.length <= 16384);
    assert(!earlyError.log.includes("failure at start"));
    assert(parseLog("project generate\n" + noise + "OK\nexit").confirmed);
    assert(parseLog(success, "[FATAL] Unable to create output\n").failureLine);
    assert(!parseLog("0 errors, 0 failed\n" + success).failureLine);
    assert(!parseLog("project generate\nexit\nOK").confirmed);
    assert(!parseLog("project generate\n", "OK\n").confirmed);
    assert(parseLog("x".repeat(70000) + "\n" + success).failureLine);
    assert(!parseLog("project generate\nOK\nproject generate\nexit").confirmed);

    for (const extension of ["c", "h", "cpp", "cc", "cxx", "hpp", "hh", "hxx"]) {
        const before = new Map([
            ["main." + extension, entry("/* USER CODE BEGIN 0 */\r\nkeep();\r\n/* USER CODE END 0 */")]
        ]);
        assert.throws(() => assertUserCodePreserved(before, new Map()), { code: "CUBEMX_USER_CODE_CHANGED" });
        assertUserCodePreserved(before, before);
    }
    const old = new Map([
        ["main.c", entry("init();\r\n")],
        [".mxproject", entry("SourceFiles=Core/Src/main.c;\r\nFlag=true\r\n")],
        ["blob.bin", entry("a\r\n")]
    ]);
    const next = new Map([
        ["main.c", entry("init();\n")],
        [".mxproject", entry("SourceFiles=Core\\Src\\main.c;\nFlag=true\n")],
        ["blob.bin", entry("a\n")]
    ]);
    const normalized = preserveTextFormatting(old, next);
    assert.strictEqual(normalized.get("main.c"), old.get("main.c"));
    assert.strictEqual(normalized.get(".mxproject"), old.get(".mxproject"));
    assert.strictEqual(normalized.get("blob.bin"), next.get("blob.bin"));
    next.set("main.c", entry("newInit();\n"));
    next.set(".mxproject", entry("SourceFiles=Core/Src/other.c;\nFlag=true\n"));
    const changed = preserveTextFormatting(old, next);
    assert.strictEqual(changed.get("main.c").bytes.toString(), "newInit();\r\n");
    assert.notStrictEqual(changed.get(".mxproject").hash, old.get(".mxproject").hash);
    const metadataBefore = new Map([
        [".mxproject", entry("[A]\nSourceFiles=Core/Src/main.c;\nFlag=true\n[B]\nValue=1\n")]
    ]);
    const metadataAfter = new Map([
        [".mxproject", entry("[B]\nValue=1\n[A]\nFlag=true\nSourceFiles=Core\\Src\\main.c;\n")]
    ]);
    assert.strictEqual(
        preserveTextFormatting(metadataBefore, metadataAfter).get(".mxproject"),
        metadataBefore.get(".mxproject")
    );
    metadataAfter.set(".mxproject", entry("[A]\nFlag=true\nFlag=false\n"));
    assert.strictEqual(
        preserveTextFormatting(metadataBefore, metadataAfter).get(".mxproject"),
        metadataAfter.get(".mxproject")
    );
    const inventory = new Map([[".mxproject", entry("[PreviousLibFiles]\nLibFiles=Drivers/a.h;Drivers/b.h;\n")]]);
    const reordered = new Map([[".mxproject", entry("[PreviousLibFiles]\nLibFiles=Drivers\\b.h;Drivers\\a.h;\n")]]);
    assert.strictEqual(preserveTextFormatting(inventory, reordered).get(".mxproject"), inventory.get(".mxproject"));

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cubemx-generation-safety-"));
    try {
        for (const underRoot of ["true", "false"]) {
            const project = path.join(root, underRoot);
            await fs.mkdir(path.join(project, "Core", "Src"), { recursive: true });
            const ioc = path.join(project, "demo.ioc");
            const content = `Mcu.Name=STM32F407VGTx\nMxCube.Version=6.18.1\nProjectManager.ProjectName=demo\nProjectManager.TargetToolchain=CMake\nProjectManager.KeepUserCode=true\nProjectManager.UnderRoot=${underRoot}\nProjectManager.MainLocation=Core/Src\nBaud=9600\n`;
            const main = path.join(project, "Core", "Src", "main.c");
            const user = "/* USER CODE BEGIN 0 */\r\nkeep();\r\n/* USER CODE END 0 */\r\n";
            await fs.writeFile(ioc, content);
            await fs.writeFile(main, user + "baud=9600;\r\n");
            await fs.writeFile(path.join(project, ".mxproject"), "SourceFiles=Core/Src/main.c;\r\n");
            await fs.writeFile(path.join(project, "CMakeLists.txt"), "target_sources(app PRIVATE stress_test.c)\r\n");
            await fs.mkdir(path.join(project, "cmake", "stm32cubemx"), { recursive: true });
            await fs.writeFile(
                path.join(project, "cmake", "stm32cubemx", "CMakeLists.txt"),
                "set(MX_Application_Src stress_test.c)\n"
            );
            const service = new CubeMxService({
                platform: "win32",
                storage: { get: () => undefined, update: async () => {} },
                config: () => ({ iocPath: ioc }),
                roots: () => [project],
                installation: async () => ({ version: "6.18.1" }),
                run: async () => ({ log: "project generate\nOK\nexit" })
            });
            const execute = async (candidate = content) => {
                const plan = await service.prepare({ content: candidate });
                return service.execute({ content: candidate, confirmationId: plan.confirmationId });
            };
            await assert.rejects(execute(content.replace("9600", "115200")), { code: "CUBEMX_OUTPUT_MISSING" });
            assert.strictEqual(await fs.readFile(ioc, "utf8"), content);
            service.options.run = async () => ({ generatedFiles: [path.join(project, "Core", "Src", "main.c")] });
            await assert.rejects(execute(), { code: "CUBEMX_OUTPUT_MISSING" });
            service.options.run = async (_tool, directory) => ({
                generatedFiles: [
                    path.join(directory, ...(underRoot === "false" ? ["demo"] : []), "Core", "Src", "main.c")
                ]
            });
            assert((await execute()).generated);
            const run = async (_tool, directory) => {
                const output = underRoot === "false" ? path.join(directory, "demo") : directory;
                const target = path.join(output, "Core", "Src", "main.c");
                assert((await fs.readFile(target, "utf8")).includes("keep();"));
                const candidate = await fs.readFile(path.join(output, "demo.ioc"), "utf8");
                await fs.writeFile(target, user.replace(/\r\n/g, "\n") + `baud=${candidate.match(/Baud=(\d+)/)[1]};\n`);
                await fs.writeFile(path.join(output, ".mxproject"), "SourceFiles=Core\\Src\\main.c;\n");
                return {};
            };
            service.options.run = async (...args) => {
                await run(...args);
                const output = underRoot === "false" ? path.join(args[1], "demo") : args[1];
                await fs.writeFile(path.join(output, "CMakeLists.txt"), "target_sources(app PRIVATE)\n");
                await fs.writeFile(
                    path.join(output, "cmake", "stm32cubemx", "CMakeLists.txt"),
                    "set(MX_Application_Src)\n"
                );
                return {};
            };
            await assert.rejects(execute(), (error) => {
                assert.strictEqual(error.code, "CUBEMX_BASELINE_DRIFT");
                assert(error.suggestedActions.some((action) => action.includes("top-level CMakeLists.txt")));
                return true;
            });
            assert((await fs.readFile(path.join(project, "CMakeLists.txt"), "utf8")).includes("stress_test.c"));
            service.options.run = run;
            const result = await execute(content.replace("9600", "115200"));
            assert(result.generated);
            assert.strictEqual(await fs.readFile(main, "utf8"), user + "baud=115200;\r\n");
            assert.strictEqual(
                await fs.readFile(path.join(project, ".mxproject"), "utf8"),
                "SourceFiles=Core/Src/main.c;\r\n"
            );
        }
        console.log("CubeMX generation safety, output freshness, formatting and streaming diagnostics passed");
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }

    await scenario("Stream classified CubeMX logs and close failed spawn log handles", async () => {
        const { EventEmitter } = require("events");
        const { runCubeMx } = require("../src/services/cubemxRunner");
        const { assertFreshOutput } = require("../src/services/cubemxProject");
        {
            const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cubemx-log-stream-"));
            try {
                const logPath = path.join(tmp, "streamed.log");
                const monitor = createLogMonitor({ logPath });
                // Normal WARN containing 'not found' must NOT set failureLine
                monitor.stdout(Buffer.from("[WARN] BankMapConfig not found\n"));
                monitor.stdout(Buffer.from("Some non-leveled file not found\n"));
                let result = monitor.finish();
                assert.strictEqual(result.failureLine, "");
                assert(result.warnings.some((w) => w.includes("BankMapConfig")));

                // Missing required firmware/dependency must set failureLine
                const monitor2 = createLogMonitor();
                monitor2.stdout(
                    Buffer.from("Firmware package STM32Cube_FW_F4_V1.28.0 not installed, please download\n")
                );
                assert(monitor2.finish().failureLine.includes("not installed"));

                // Wrapped missing-firmware dialog must still block generation even when CubeMX prints OK
                const monitorWrappedMissing = createLogMonitor();
                monitorWrappedMissing.stdout(
                    Buffer.from(
                        [
                            "project generate",
                            "2027-01-01 23:27:18,856 [INFO] MxPopupWrapper:64 - Popup dialog Project Manager Settings: The Firmware Package (STM32Cube FW_F7 V1.17.4) or one of its dependencies required by the Project is not available in your STM32CubeMX Repository.",
                            "OK"
                        ].join("\n") + "\n"
                    )
                );
                assert(monitorWrappedMissing.finish().failureLine.includes("not available"));

                // Wrapped warning/recommendation popups, ImportTextPane optional messages, and ProjectBuilder
                // IP-not-ready records are captured as priority warnings without blocking generation,
                // keep multi-line popup bodies, and stay ahead of 50+ startup PackLoader warnings.
                const monitorWrappedWarn = createLogMonitor();
                const noise = Array.from({ length: 55 }, (_, i) => `[WARN] PackLoader:240 - Cannot read pack ${i}`);
                monitorWrappedWarn.stdout(
                    Buffer.from(
                        [
                            ...noise,
                            "2027-01-01 23:25:20,100 [INFO] ImportTextPane:234 - (OptionalMessage_ERROR) IP (I2C2) : Invalid parameter (I2C_Speed)",
                            "2027-01-01 23:25:20,101 [INFO] ImportTextPane:234 - (OptionalMessage_WARN) Unknown mode (GPIO_Output) for pin (PE5)",
                            "project generate",
                            "2027-01-01 23:25:23,320 [INFO] ProjectBuilder:2453 - IP not ready for code generation: I2C2",
                            "2027-01-01 23:25:23,330 [INFO] MxPopupWrapper:72 - Popup dialog Warning: Code Generation: WARNINGS:",
                            "\r  - Main Config: These peripherals still have some not configured or wrong parameter values:",
                            "\r[I2C2]",
                            "\r    Do you still want to generate code ? has been wrapped, default Answer was returned",
                            "OK"
                        ].join("\n") + "\n"
                    )
                );
                const resWrappedWarn = monitorWrappedWarn.finish();
                assert.strictEqual(resWrappedWarn.failureLine, "");
                assert.strictEqual(resWrappedWarn.confirmed, true);
                assert.strictEqual(resWrappedWarn.warnings.length, 50);
                assert(resWrappedWarn.warnings[0].includes("Invalid parameter (I2C_Speed)"));
                assert(resWrappedWarn.warnings[1].includes("Unknown mode (GPIO_Output)"));
                assert(resWrappedWarn.warnings[2].includes("IP not ready for code generation: I2C2"));
                assert(resWrappedWarn.warnings[3].includes("Warning: Code Generation"));
                assert(resWrappedWarn.warnings[3].includes("[I2C2]"));

                // assertFreshOutput surfaces IP-not-ready clues and marks cleaned stage directory
                const staleOut = path.join(tmp, "stale-out");
                await fs.mkdir(path.join(staleOut, "Src"), { recursive: true });
                const staleMain = path.join(staleOut, "Src", "main.c");
                await fs.writeFile(staleMain, "int main(void){}\n");
                await fs.utimes(staleMain, 1, 1);
                await assert.rejects(
                    assertFreshOutput(staleOut, [path.join("Src", "main.c")], [], {
                        log: [
                            "2027-01-01 23:08:30,374 [INFO] ProjectBuilder:2436 - IP not ready for code generation: Clock",
                            "2027-01-01 23:08:30,375 [INFO] ProjectBuilder:2453 - IP not ready for code generation: RCC"
                        ].join("\n"),
                        warningSummary: "Popup dialog Warning: Code Generation"
                    }),
                    (err) => {
                        assert.strictEqual(err.code, "CUBEMX_OUTPUT_MISSING");
                        assert.match(err.message, /Clock, RCC/);
                        assert.deepStrictEqual(err.details.notReadyIps, ["Clock", "RCC"]);
                        assert.strictEqual(err.details.stageCleaned, true);
                        assert.ok(err.details.diagnosticTail.includes("IP not ready for code generation: Clock"));
                        assert.strictEqual(err.details.warningSummary, "Popup dialog Warning: Code Generation");
                        return true;
                    }
                );

                // ERROR followed later by OK: failureLine is still set
                const monitor3 = createLogMonitor();
                monitor3.stdout(Buffer.from("[ERROR] compilation error\nproject generate\nOK\nexit\n"));
                const res3 = monitor3.finish();
                assert(res3.failureLine.includes("[ERROR]"));
                assert(res3.confirmed); // confirmed generate, but failureLine prevents clean success

                // Verify streaming to disk exists
                assert((await fs.readFile(logPath, "utf8")).includes("BankMapConfig"));

                // Overlong line
                const monitor4 = createLogMonitor();
                monitor4.stdout(Buffer.from("A".repeat(70000) + "\n"));
                assert(monitor4.finish().failureLine.includes("exceeds 64 KiB"));

                // runCubeMx process spawn error cleans up log fd
                const spawnErrLog = path.join(tmp, "spawn-err.log");
                const mockChild = new EventEmitter();
                mockChild.stdout = new EventEmitter();
                mockChild.stderr = new EventEmitter();
                mockChild.kill = () => {};
                const fakeSpawn = () => {
                    process.nextTick(() => mockChild.emit("error", new Error("java ENOENT")));
                    return mockChild;
                };
                await assert.rejects(
                    runCubeMx({ java: "java", executable: "cube.jar" }, tmp, "test.ioc", {
                        logPath: spawnErrLog,
                        spawn: fakeSpawn
                    }),
                    (err) => err.code === "CUBEMX_START_FAILED"
                );
                // File handle must be closed, so unlink will succeed without EBUSY on Windows
                await fs.unlink(spawnErrLog);
            } finally {
                await fs.rm(tmp, { recursive: true, force: true });
            }
        }
    });

    await scenario("Distinguish user code edits from generated edits and corrupt markers", async () => {
        const { classifyUserCodeChanges } = require("../src/services/cubemxOperations");
        {
            const validC = [
                "/* USER CODE BEGIN 0 */",
                "int a = 1;",
                "/* USER CODE END 0 */",
                "void init() {}",
                "/* USER CODE BEGIN 1 */",
                "int b = 2;",
                "/* USER CODE END 1 */"
            ].join("\n");

            const userModifiedC = [
                "/* USER CODE BEGIN 0 */",
                "int a = 999;",
                "/* USER CODE END 0 */",
                "void init() {}",
                "/* USER CODE BEGIN 1 */",
                "int b = 2;",
                "/* USER CODE END 1 */"
            ].join("\n");

            const generatedModifiedC = [
                "/* USER CODE BEGIN 0 */",
                "int a = 1;",
                "/* USER CODE END 0 */",
                "void init_renamed() {}",
                "/* USER CODE BEGIN 1 */",
                "int b = 2;",
                "/* USER CODE END 1 */"
            ].join("\n");

            const corruptedC = [
                "/* USER CODE BEGIN 0 */",
                "int a = 1;",
                "/* USER CODE BEGIN 0 */" // Duplicate
            ].join("\n");

            for (const { name, content, expected } of [
                {
                    name: "user code edit",
                    content: userModifiedC,
                    expected: { classifiable: true, generatedChanged: false, userChanged: true }
                },
                {
                    name: "generated code edit",
                    content: generatedModifiedC,
                    expected: { classifiable: true, generatedChanged: true }
                },
                { name: "duplicate user code marker", content: corruptedC, expected: { classifiable: false } }
            ]) {
                const result = classifyUserCodeChanges(validC, content);
                for (const [key, value] of Object.entries(expected)) {
                    assert.strictEqual(result[key], value, `${name}: ${key}`);
                }
            }
        }
    });

    await scenario("Recover interrupted operations after an extension restart", async () => {
        const { CubeMxOperationStore } = require("../src/services/cubemxOperations");
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "cubemx-operation-restart-"));
        try {
            const project = path.join(root, "project");
            const storageDir = path.join(root, "storage");
            await fs.mkdir(project);

            // Extension restart: uncompleted operations marked interrupted
            const store = new CubeMxOperationStore(storageDir);
            const restartedOp = await store.createOperation(project, {
                type: "generate",
                stage: "baseline"
            });
            const restartedWritingOp = await store.createOperation(project, {
                type: "generate",
                stage: "writing"
            });
            // Create new store instance pointing to same storage to simulate restart
            const store2 = new CubeMxOperationStore(storageDir);
            const op1 = await store2.getOperation(project, restartedOp.operationId);
            assert.strictEqual(op1.status, "interrupted");
            assert.strictEqual(op1.sourceProjectStatus, "unchanged");

            const op2 = await store2.getOperation(project, restartedWritingOp.operationId);
            assert.strictEqual(op2.status, "interrupted");
            assert.strictEqual(op2.sourceProjectStatus, "unknown");
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });
    await scenario("Identify changed user code block names", async () => {
        const { changedUserCodeBlockNames } = require("../src/services/cubemxOperations");
        assert.deepStrictEqual(
            changedUserCodeBlockNames(
                "/* USER CODE BEGIN 0 */\nint a = 1;\n/* USER CODE END 0 */",
                "/* USER CODE BEGIN 0 */\nint a = 2;\n/* USER CODE END 0 */"
            ),
            ["0"]
        );
    });

    await scenario("Prioritize candidate-only warnings ahead of baseline-repeated warnings", async () => {
        const { CubeMxService } = require("../src/services/cubemxService");
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "cubemx-warn-diff-"));
        try {
            const proj = path.join(root, "demo");
            await fs.mkdir(path.join(proj, "Core", "Src"), { recursive: true });
            const ioc = path.join(proj, "demo.ioc");
            const baseIoc = [
                "Mcu.Name=STM32F407VGTx",
                "MxCube.Version=6.18.1",
                "ProjectManager.ProjectName=demo",
                "ProjectManager.TargetToolchain=CMake",
                "ProjectManager.KeepUserCode=true",
                "ProjectManager.UnderRoot=true",
                "ProjectManager.MainLocation=Core/Src",
                "USART1.BaudRate=115200",
                ""
            ].join("\n");
            await fs.writeFile(ioc, baseIoc);
            const mainC = "/* USER CODE BEGIN 0 */\n/* USER CODE END 0 */\nint main(void) { return 0; }\n";
            await fs.writeFile(path.join(proj, "Core", "Src", "main.c"), mainC);

            const service = new CubeMxService({
                platform: "win32",
                storage: { get: () => undefined, update: async () => {} },
                storageDir: path.join(root, "storage"),
                stagingDir: path.join(root, "staging"),
                fullAccess: () => true,
                installation: async () => ({
                    executable: path.join(root, "STM32CubeMX.exe"),
                    java: "java.exe",
                    platform: "win32",
                    version: "6.18.1"
                }),
                config: () => ({ cubemxPath: path.join(root, "STM32CubeMX.exe"), iocPath: ioc }),
                roots: () => [root],
                run: async (_tool, dir, _name, opts) => {
                    const outMain = path.join(dir, "Core", "Src", "main.c");
                    await fs.writeFile(outMain, mainC);
                    if (opts.stage === "baseline") {
                        return {
                            log: "project generate\nOK\n",
                            logPath: opts.logPath,
                            generatedFiles: [outMain],
                            warnings: [
                                "2027-01-02 00:00:01,000 [INFO] ImportTextPane:234 - (OptionalMessage_ERROR) IP (RCC) : Invalid parameter (FamilyName)",
                                "2027-01-02 00:00:01,001 [WARN] ApiDb:259 - Baseline-only noise"
                            ]
                        };
                    }
                    return {
                        log: "project generate\nOK\n",
                        logPath: opts.logPath,
                        generatedFiles: [outMain],
                        warnings: [
                            "2027-01-02 00:00:09,000 [INFO] ImportTextPane:234 - (OptionalMessage_ERROR) IP (RCC) : Invalid parameter (FamilyName)",
                            "2027-01-02 00:00:09,001 [INFO] ImportTextPane:234 - (OptionalMessage_ERROR) IP (I2C2) : Invalid parameter (I2C_Speed)"
                        ]
                    };
                }
            });

            const prep = await service.prepare({ changes: { "USART1.BaudRate": "9600" } });
            const gen = await service.execute({ candidateHash: prep.candidateHash });
            assert.strictEqual(gen.warnings.length, 2);
            assert.ok(gen.warnings[0].includes("Invalid parameter (I2C_Speed)"));
            assert.ok(gen.warnings[1].includes("Invalid parameter (FamilyName)"));
            assert.ok(!gen.warnings.some((w) => w.includes("Baseline-only noise")));
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
