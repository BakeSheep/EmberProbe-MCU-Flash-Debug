"use strict";
const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { CubeMxService } = require("../src/services/cubemxService");
const { describeClassicQueryCommands, queryClassicProject } = require("../src/services/cubemxDb");

const MCU_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Mcu ClockTree="STM32H7" Family="STM32H7" Line="STM32H750 Value line" Package="LQFP100" RefName="STM32H750VBTx">
    <Core>ARM Cortex-M7</Core>
    <Frequency>480</Frequency>
    <Ram>864</Ram>
    <Flash>128</Flash>
    <Die>DIE450</Die>
    <IP InstanceName="DEBUG" Name="DEBUG" Version="STM32H7_sys_v1_1"/>
    <IP InstanceName="GPIO" Name="GPIO" Version="STM32H747_gpio_v1_0"/>
    <IP InstanceName="I2C2" Name="I2C" PowerDomain="D2" Version="i2c2_v1_1F7_Cube"/>
    <IP InstanceName="RCC" Name="RCC" PowerDomain="D3" Version="STM32H7_rcc_v1_0"/>
    <Pin Name="PH0-OSC_IN (PH0)" Position="12" Type="I/O">
        <Signal Name="RCC_OSC_IN"/>
        <Signal IOModes="Input,Output,Analog" Name="GPIO"/>
    </Pin>
    <Pin Name="PB10" Position="46" Type="I/O">
        <Signal Name="I2C2_SCL"/>
        <Signal IOModes="Input,Output" Name="GPIO"/>
    </Pin>
    <Pin Name="PA13 (JTMS/SWDIO)" Position="72" Type="I/O">
        <Signal Name="DEBUG_JTMS-SWDIO"/>
        <Signal IOModes="Input,Output" Name="GPIO"/>
    </Pin>
</Mcu>`;

const DEBUG_XML = `<?xml version="1.0" encoding="UTF-8"?>
<IP Name="DEBUG" Version="STM32H7_sys_v1_1">
    <About>DEBUG: System</About>
    <ModeLogicOperator Name="OR">
        <Mode Name="Debug">
            <ModeLogicOperator Name="XOR">
                <Mode Name="Serial_Wire" UserName="Serial Wire">
                    <SignalLogicalOp Name="AND">
                        <Signal Name="JTCK-SWCLK"/>
                        <Signal Name="JTMS-SWDIO"/>
                    </SignalLogicalOp>
                </Mode>
            </ModeLogicOperator>
        </Mode>
    </ModeLogicOperator>
</IP>`;

const GPIO_XML = `<?xml version="1.0" encoding="UTF-8"?>
<IP Name="GPIO" Version="STM32H747_gpio_v1_0">
    <About>GPIO: General Purpose Input Output</About>
    <RefParameter Name="PinState" Comment="GPIO output level" Type="list" DefaultValue="GPIO_PIN_RESET">
        <PossibleValue Value="GPIO_PIN_RESET" Comment="Low"/>
        <PossibleValue Value="GPIO_PIN_SET" Comment="High"/>
    </RefParameter>
    <RefParameter Name="GPIO_PuPd" Comment="GPIO Pull-up/Pull-down" Type="list" DefaultValue="GPIO_NOPULL">
        <PossibleValue Value="GPIO_NOPULL" Comment="No pull"/>
        <PossibleValue Value="GPIO_PULLDOWN" Comment="Pull-down"/>
    </RefParameter>
</IP>`;

const I2C_XML = `<?xml version="1.0" encoding="UTF-8"?>
<IP Name="I2C" Version="i2c2_v1_1F7_Cube">
    <About>I2C: Inter-Integrated Circuit</About>
    <RefParameter Name="I2C_Speed_Mode" Comment="Speed Mode" Type="list" DefaultValue="I2C_Standard">
        <PossibleValue Value="I2C_Standard"/>
        <PossibleValue Value="I2C_Fast"/>
    </RefParameter>
    <RefParameter Name="Speed" Comment="I2C Speed Frequency (KHz)" Type="integer" DefaultValue="100" Min="1" Max="100"/>
    <RefParameter Name="CustomTiming" Comment="Custom Timing" Type="list" DefaultValue="Disabled">
        <PossibleValue Value="Disabled"/>
        <PossibleValue Value="Enabled"/>
    </RefParameter>
    <RefParameter Name="Timing" Comment="Timing" Type="string" DefaultValue="0x10707DBC"/>
</IP>`;

const RCC_EXTRA_PARAMS = Array.from(
    { length: 60 },
    (_, index) => `<RefParameter Name="ExtraClkParam_${index}" Type="integer" DefaultValue="${index}" Visible="false"/>`
).join("\n    ");

const RCC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<IP Name="RCC" Version="STM32H7_rcc_v1_0">
    <About>RCC: Reset and Clock Control</About>
    <RefParameter Name="HSE_VALUE" Comment="HSE OSC" Type="double" DefaultValue="25000000" Min="4000000" Max="48000000" Unit="MHz">
        <Condition Expression="HSEOscillator"/>
    </RefParameter>
    <RefParameter Name="HSE_VALUE" Comment="HSE OSC" Type="double" DefaultValue="25000000" Min="4000000" Max="50000000" Unit="MHz"/>
    <RefParameter Name="D1PPRE" Comment="D1PPRE Clock Divider" Type="list" DefaultValue="RCC_APB3_DIV1" Visible="false">
        <PossibleValue Value="RCC_APB3_DIV1"/>
        <PossibleValue Value="RCC_APB3_DIV2"/>
    </RefParameter>
    ${RCC_EXTRA_PARAMS}
    <ModeLogicOperator Name="OR">
        <Mode Name="HSE" UserName="High Speed Clock (HSE)">
            <ModeLogicOperator Name="XOR">
                <Mode Name="HSE-External-Oscillator" UserName="Crystal/Ceramic Resonator">
                    <SignalLogicalOp Name="AND">
                        <Signal Name="OSC_IN"/>
                        <Signal Name="OSC_OUT"/>
                    </SignalLogicalOp>
                </Mode>
            </ModeLogicOperator>
        </Mode>
    </ModeLogicOperator>
</IP>`;

(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-cubemx-db-"));
    try {
        const cubeDir = path.join(root, "STM32CubeMX");
        await fs.mkdir(path.join(cubeDir, "db", "mcu", "IP"), { recursive: true });
        await fs.writeFile(path.join(cubeDir, "STM32CubeMX"), "stub");
        await fs.writeFile(path.join(cubeDir, "db", "mcu", "STM32H750VBTx.xml"), MCU_XML);
        await fs.writeFile(path.join(cubeDir, "db", "mcu", "IP", "DEBUG-STM32H7_sys_v1_1_Modes.xml"), DEBUG_XML);
        await fs.writeFile(path.join(cubeDir, "db", "mcu", "IP", "GPIO-STM32H747_gpio_v1_0_Modes.xml"), GPIO_XML);
        await fs.writeFile(path.join(cubeDir, "db", "mcu", "IP", "I2C-i2c2_v1_1F7_Cube_Modes.xml"), I2C_XML);
        await fs.writeFile(path.join(cubeDir, "db", "mcu", "IP", "RCC-STM32H7_rcc_v1_0_Modes.xml"), RCC_XML);

        const ws = path.join(root, "ws");
        await fs.mkdir(ws);
        const ioc = path.join(ws, "demo.ioc");
        await fs.writeFile(
            ioc,
            [
                "Mcu.Name=STM32H750VBTx",
                "MxCube.Version=6.18.1",
                "ProjectManager.ProjectName=demo",
                "ProjectManager.TargetToolchain=CMake",
                "ProjectManager.KeepUserCode=true",
                "ProjectManager.UnderRoot=true",
                "Mcu.IPNb=1",
                "Mcu.IP0=RCC",
                "Mcu.PinsNb=1",
                "Mcu.Pin0=PB10",
                "PB10.Signal=I2C2_SCL",
                "RCC.HSE_VALUE=8000000",
                "RCC.SYSCLKFreq_VALUE=64000000",
                ""
            ].join("\n")
        );

        const service = new CubeMxService({
            platform: "linux",
            storage: { get: () => undefined, update: async () => {} },
            storageDir: path.join(root, "storage"),
            stagingDir: path.join(root, "staging"),
            fullAccess: () => true,
            installation: async () => ({
                executable: path.join(cubeDir, "STM32CubeMX"),
                java: "java",
                platform: "linux",
                version: "6.18.1"
            }),
            config: () => ({ cubemxPath: path.join(cubeDir, "STM32CubeMX"), iocPath: ioc }),
            roots: () => [ws]
        });

        await scenario(
            "Query classic CubeMX local XML DB for peripherals, pins, modes, parameters, clocks, and candidates",
            async () => {
                assert.ok(describeClassicQueryCommands().some((c) => c.command === "pinout pin"));

                const batch = await service.query({
                    operations: [
                        { command: "peripherals list", args: { search: "DEBUG|RCC" } },
                        { command: "peripherals view", args: { peripheral: "DEBUG" } },
                        { command: "peripherals view", args: { peripheral: "RCC", search: "HSE" } },
                        { command: "pinout all-pins", args: { short: true } },
                        { command: "pinout assigned-pins" },
                        { command: "pinout pin", args: { pin: "PA13" } },
                        { command: "pinout pin", args: { pin: "PH0" } },
                        { command: "sw-config list-available-parameters", args: { peripheral: "GPIO" } },
                        { command: "sw-config list-available-parameters", args: { peripheral: "RCC" } },
                        { command: "clock get-clocks" }
                    ],
                    filter: "PinState|HSE_VALUE|D1PPRE"
                });

                assert.strictEqual(batch.generator, "cubemx");
                assert.strictEqual(batch.source, "local-db");
                assert.strictEqual(batch.status, "ok");
                assert.strictEqual(batch.succeeded, 10);
                assert.strictEqual(batch.failed, 0);
                assert.strictEqual(batch.mcu.refName, "STM32H750VBTx");
                assert.strictEqual(batch.mcu.frequencyMHz, 480);
                assert.strictEqual(batch.results[0].ok, true);
                assert.strictEqual(batch.results[0].index, 0);

                assert.deepStrictEqual(
                    batch.results[0].data.peripherals.map((p) => [p.instance, p.enabled]),
                    [
                        ["DEBUG", false],
                        ["RCC", true]
                    ]
                );
                assert.strictEqual(batch.results[1].data.modes[0].mode, "Serial_Wire");
                assert.strictEqual(batch.results[2].data.modes[0].mode, "HSE-External-Oscillator");
                assert.strictEqual(batch.results[3].data.count, 3);
                assert.strictEqual(batch.results[3].data.pins[0].signals, undefined);
                assert.strictEqual(batch.results[4].data.pins[0].name, "PB10");
                assert.strictEqual(batch.results[5].data.matches[0].name, "PA13 (JTMS/SWDIO)");
                assert.strictEqual(batch.results[6].data.matches[0].name, "PH0-OSC_IN (PH0)");

                const gpioParams = batch.results[7].data.parameters;
                assert.strictEqual(gpioParams.length, 1);
                assert.strictEqual(gpioParams[0].parameter, "PinState");
                assert.deepStrictEqual(gpioParams[0].values, ["GPIO_PIN_RESET", "GPIO_PIN_SET"]);

                const rccParams = batch.results[8].data.parameters;
                const hseParam = rccParams.find((p) => p.parameter === "HSE_VALUE");
                assert.strictEqual(hseParam.currentValue, "8000000");
                assert.strictEqual(hseParam.bounds.max, "50000000");
                const d1ppre = rccParams.find((p) => p.parameter === "D1PPRE");
                assert.deepStrictEqual(d1ppre.values, ["RCC_APB3_DIV1", "RCC_APB3_DIV2"]);

                assert.strictEqual(batch.results[9].data.sourcesAndPll.HSE_VALUE, "8000000");

                // Querying a staged candidate reflects candidate edits without modifying workspace .ioc.
                const prepared = await service.prepare({
                    changes: {
                        "Mcu.Pin1": "PA13 (JTMS/SWDIO)",
                        "Mcu.PinsNb": "2",
                        "PA13 (JTMS/SWDIO).Signal": "DEBUG_JTMS-SWDIO"
                    }
                });
                const candQuery = await service.query({
                    candidateHash: prepared.candidateHash,
                    operations: [{ command: "pinout assigned-pins", args: { short: true } }]
                });
                assert.strictEqual(candQuery.candidateHash, prepared.candidateHash);
                assert.strictEqual(candQuery.results[0].data.count, 2);
                assert.ok(candQuery.results[0].data.pins.some((p) => p.name === "PA13 (JTMS/SWDIO)"));

                // Unfiltered large-IP parameter list is capped with a hint and prioritizes configured params.
                const rccUnfiltered = await service.query({
                    operations: [
                        { command: "sw-config list-available-parameters", args: { peripheral: "RCC" } },
                        { command: "peripherals view", args: { peripheral: "I2C2" } },
                        { command: "sw-config list-available-parameters", args: { peripheral: "I2C2" } }
                    ]
                });
                const rccData = rccUnfiltered.results[0].data;
                assert.strictEqual(rccData.truncated, true);
                assert.strictEqual(rccData.shown, 50);
                assert.strictEqual(rccData.parameters[0].parameter, "HSE_VALUE");
                assert.ok(rccData.hint.includes("filter"));
                assert.ok(rccUnfiltered.results[1].data.cliNote.includes("CustomTiming=Enabled"));
                assert.ok(rccUnfiltered.results[2].data.cliNote.includes("CustomTiming=Enabled"));

                // Short pin names in .ioc still resolve assigned status in pinout all-pins / pinout pin.
                const shortPinCand = await service.prepare({
                    changes: {
                        "Mcu.Pin1": "PA13",
                        "Mcu.PinsNb": "2",
                        "PA13.Signal": "DEBUG_JTMS-SWDIO"
                    }
                });
                const shortPinQuery = await service.query({
                    candidateHash: shortPinCand.candidateHash,
                    operations: [
                        { command: "pinout all-pins", args: { short: true } },
                        { command: "pinout pin", args: { pin: "PA13" } }
                    ]
                });
                const pa13All = shortPinQuery.results[0].data.pins.find((p) => p.name === "PA13 (JTMS/SWDIO)");
                assert.strictEqual(pa13All.assigned, "DEBUG_JTMS-SWDIO");
                assert.strictEqual(shortPinQuery.results[1].data.matches[0].configured.Signal, "DEBUG_JTMS-SWDIO");
            }
        );

        await scenario("Surface local DB static preflight warnings in cubemx_prepare", async () => {
            const bad = await service.prepare({
                changes: {
                    "Mcu.IP1": "I2C2",
                    "Mcu.IPNb": "2",
                    "Mcu.Pin1": "PA13",
                    "Mcu.Pin2": "PH0-OSC_IN",
                    "Mcu.PinsNb": "3",
                    "PA13.Signal": "SYS_JTMS-SWDIO",
                    "PH0-OSC_IN (PH0).Signal": "GPIO_Output",
                    "PH0-OSC_IN (PH0).Mode": "GPIO_Output",
                    "I2C2.I2C_Speed": "100",
                    "I2C2.IPParameters": "I2C_Speed,Speed",
                    "RCC.PLLRGE": "RCC_PLL1VCIRANGE_2",
                    "RCC.D1PPRE": "RCC_APB3_DIV2"
                }
            });
            assert.ok(Array.isArray(bad.warnings) && bad.warnings.length >= 6);
            assert.ok(bad.warnings.some((w) => w.includes('differs from MCU DB name "PA13 (JTMS/SWDIO)"')));
            assert.ok(bad.warnings.some((w) => w.includes('differs from MCU DB name "PH0-OSC_IN (PH0)"')));
            assert.ok(bad.warnings.some((w) => w.includes('Signal "SYS_JTMS-SWDIO" is not listed')));
            assert.ok(bad.warnings.some((w) => w.includes("should not set") && w.includes(".Mode")));
            assert.ok(bad.warnings.some((w) => w.includes("I2C2.I2C_Speed")));
            assert.ok(bad.warnings.some((w) => w.includes("RCC.PLLRGE")));
            assert.ok(bad.warnings.some((w) => w.includes("does not recalculate I2C2.Timing")));

            // Explicit I2C2 CustomTiming + Timing and valid DB keys produce zero warnings.
            const clean = await service.prepare({
                changes: {
                    "Mcu.IP1": "I2C2",
                    "Mcu.IPNb": "2",
                    "I2C2.Speed": "100",
                    "I2C2.CustomTiming": "Enabled",
                    "I2C2.Timing": "0x307277AF",
                    "I2C2.IPParameters": "Speed,CustomTiming,Timing",
                    "RCC.D1PPRE": "RCC_APB3_DIV2"
                }
            });
            assert.strictEqual(clean.warnings, undefined);
        });

        await scenario("Handle invalid arguments, partial batch failures, and path traversal", async () => {
            await assert.rejects(service.query({ operations: [] }), { code: "INVALID_ARGUMENT" });
            await assert.rejects(service.query({ operations: [{ command: "unknown cmd" }] }), {
                code: "INVALID_ARGUMENT"
            });
            const partial = await service.query({
                operations: [
                    { command: "clock get-clocks" },
                    { command: "pinout pin", args: { pin: "PZ99" } },
                    { command: "peripherals view", args: { peripheral: "NOPE" } }
                ]
            });
            assert.strictEqual(partial.status, "partial");
            assert.strictEqual(partial.succeeded, 1);
            assert.strictEqual(partial.failed, 2);
            assert.deepStrictEqual(partial.failedIndices, [1, 2]);
            assert.strictEqual(partial.results[0].ok, true);
            assert.strictEqual(partial.results[1].ok, false);
            assert.strictEqual(partial.results[1].error.code, "CUBEMX_DB_MISSING");
            assert.strictEqual(partial.results[2].ok, false);
            assert.strictEqual(partial.results[2].error.code, "CUBEMX_DB_MISSING");
            await assert.rejects(
                service.query({ operations: [{ command: "clock get-clocks" }], filter: "bad\nfilter" }),
                { code: "INVALID_ARGUMENT" }
            );
            await assert.rejects(
                queryClassicProject(
                    {
                        inspect: async () => ({
                            root: ws,
                            ioc,
                            tool: { executable: path.join(cubeDir, "STM32CubeMX") },
                            values: { "Mcu.Name": "../escape" }
                        })
                    },
                    { operations: [{ command: "clock get-clocks" }] }
                ),
                { code: "CUBEMX_IOC_INVALID" }
            );
        });

        console.log("Classic CubeMX local DB query tests passed");
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
