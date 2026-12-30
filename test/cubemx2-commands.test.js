"use strict";
const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { QUERY, MUTATING, MAX_OPERATIONS, commandArgs, operationList } = require("../src/services/cubemx2Commands");

(async () => {
    await scenario("Build argument vectors with values bound to their option", () => {
        assert.deepStrictEqual(commandArgs({ command: "peripherals  view", args: { peripheral: "USART1" } }), [
            "peripherals",
            "view",
            "--peripheral=USART1"
        ]);
        assert.deepStrictEqual(
            commandArgs(
                { command: "peripherals enable", args: { peripheral: "USART1", mode: "Async", override: true } },
                { mutating: true }
            ),
            ["peripherals", "enable", "--peripheral=USART1", "--mode=Async", "--override"]
        );
        // A value that looks like an option stays part of its own option.
        assert.deepStrictEqual(
            commandArgs({ command: "clock set-value", args: { id: "SYSCLK", value: "--force" } }, { mutating: true }),
            ["clock", "set-value", "--id=SYSCLK", "--value=--force"]
        );
        assert.deepStrictEqual(commandArgs({ command: "pinout pin", args: { pin: "PA9", short: false } }), [
            "pinout",
            "pin",
            "--pin=PA9"
        ]);
        assert.deepStrictEqual(commandArgs({ command: "nvic set-grouping", args: { value: 4 } }, { mutating: true }), [
            "nvic",
            "set-grouping",
            "--value=4"
        ]);
        assert.deepStrictEqual(commandArgs({ command: "ide-project build-target list" }), [
            "ide-project",
            "build-target",
            "list"
        ]);
    });

    await scenario("Reject commands and options outside the allowlist", () => {
        const rejects = (operation, options, pattern) =>
            assert.throws(
                () => commandArgs(operation, options),
                (error) => {
                    assert.strictEqual(error.code, "CUBEMX2_OPERATION_INVALID");
                    if (pattern) assert.match(error.message, pattern);
                    return true;
                }
            );
        // Mutations are refused where only queries may run.
        rejects({ command: "peripherals enable", args: { peripheral: "USART1" } }, {}, /cubemx_prepare/);
        for (const command of [
            "ide-project generate",
            "project save",
            "project create-from-mcu",
            "project delete",
            "pack-manager install",
            "middleware enable-middleware",
            "utilities enable-utility",
            "ide-project set-destination",
            "ide-project set-modifiable-base-dir",
            "shutdown",
            ""
        ])
            rejects({ command }, { mutating: true }, /Unsupported CubeMX2 command/);
        rejects({ command: "peripherals view", args: { "project-path": "x.ioc2" } }, {}, /Unsupported option/);
        rejects({ command: "peripherals view", args: { port: "1" } }, {}, /Unsupported option/);
        rejects({ command: "peripherals view", args: { host: "example.com" } }, {}, /Unsupported option/);
        rejects({ command: "peripherals list", args: { enabled: "yes" } }, {}, /flag/);
        for (const value of ["", "a\nb", "a\0", "x".repeat(4097), { nested: 1 }, ["a"], Infinity])
            rejects({ command: "peripherals view", args: { peripheral: value } }, {}, /single-line/);
        rejects(null);
        rejects(["peripherals list"]);
        rejects({ command: "peripherals view", args: ["USART1"] });
    });

    await scenario("Bound operation lists, mark project-less commands, and describe CLI metadata", () => {
        const { describeCommands } = require("../src/services/cubemx2Commands");
        const list = operationList([
            { command: "peripherals list" },
            { command: "peripherals description", args: { peripheral: "USART1", cpn: "STM32C593RET6" } }
        ]);
        assert.deepStrictEqual(
            list.map((item) => [item.command, item.usesProject]),
            [
                ["peripherals list", true],
                ["peripherals description", false]
            ]
        );
        const described = describeCommands();
        const descEntry = described.query.find((entry) => entry.command === "peripherals description");
        assert.strictEqual(descEntry?.usesProject, false);
        assert.strictEqual(described.query.find((entry) => entry.command === "peripherals list")?.usesProject, true);
        assert.ok(described.mutating.some((entry) => entry.command === "peripherals enable"));
        for (const value of [[], {}, Array(MAX_OPERATIONS + 1).fill({ command: "peripherals list" })])
            assert.throws(() => operationList(value), { code: "CUBEMX2_OPERATION_INVALID" });
        for (const command of [...Object.keys(QUERY), ...Object.keys(MUTATING)])
            assert.doesNotMatch(command, /generate|save|create|delete|pack-manager|enable-middleware|enable-utility/);
        for (const schema of [...Object.values(QUERY), ...Object.values(MUTATING)])
            for (const name of Object.keys(schema)) assert.doesNotMatch(name, /^(project-path|port|host|destination)$/);
    });

    console.log("CubeMX2 command allowlist and argument binding passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
