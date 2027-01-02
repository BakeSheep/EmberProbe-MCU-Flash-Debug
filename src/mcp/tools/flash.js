"use strict";
const { str, int, object, confirmation, flashPlan } = require("./common");

const FLASH_TOOLS = [
    {
        name: "elf_analyze",
        title: "Analyze ELF memory",
        toolset: "core",
        description: "Flash/RAM usage by region, section and top symbols.",
        methods: ["elf.analyze"],
        inputSchema: object({ top: int("", 1, 100), mapFile: str(), linkerScript: str() }),
        resolveMethod: () => "elf.analyze",
        request: (args) => ({ method: "elf.analyze", params: args })
    },
    {
        name: "flash_plan",
        title: "Preview flash or deployment",
        toolset: "core",
        description: "Read-only flash preflight (omit profile/scope for single ELF) or deployment plan.",
        methods: ["deployment.plan", "deployment.list", "flash.plan", "config.get", "probe.list"],
        kind: "flash",
        operation: "flash.plan",
        inputSchema: object({
            ...flashPlan,
            profile: str("", { pattern: "^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$" }),
            scope: str("", { enum: ["application", "all"] })
        }),
        resolveMethod: (args) =>
            args?.profile !== undefined || args?.scope !== undefined ? "deployment.plan" : "flash.plan"
    },
    {
        name: "flash_program",
        title: "Program firmware",
        toolset: "core",
        description: "Erase, program, verify and reset target Flash.",
        methods: ["flash.plan", "flash.authorize", "flash.execute"],
        kind: "flash",
        operation: "flash.execute",
        confirm: true,
        destructive: true,
        hardware: true,
        inputSchema: object({ ...flashPlan, ...confirmation }),
        resolveMethod: () => "flash.execute"
    },
    {
        name: "flash_verify",
        title: "Verify firmware",
        toolset: "core",
        description: "Verify on-chip Flash against ELF without erasing (briefly halts target).",
        methods: ["flash.plan", "flash.authorize", "flash.verify"],
        kind: "flash",
        operation: "flash.verify",
        confirm: true,
        hardware: true,
        inputSchema: object({ ...flashPlan, confirmationId: confirmation.confirmationId }),
        resolveMethod: () => "flash.verify"
    }
];

module.exports = { FLASH_TOOLS };
