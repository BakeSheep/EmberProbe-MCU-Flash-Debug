"use strict";
const { CMAKE_PRESET } = require("../../services/preFlashBuild");
const { str, int, bool, panelId, object } = require("./common");

const WORKSPACE_STATUS_SECTIONS = Object.freeze([
    "overview",
    "config",
    "capabilities",
    "permissions",
    "build",
    "sampling",
    "rtt",
    "debug",
    "charts",
    "watch",
    "discover",
    "backend",
    "cubemx"
]);

const WORKSPACE_TOOLS = [
    {
        name: "workspace_list",
        title: "List projects",
        toolset: "core",
        description: "List enabled project windows and stable workspaceId values.",
        methods: [],
        inputSchema: object(),
        resolveMethod: () => "workspace.list",
        request: () => ({ method: "workspace.list" })
    },
    {
        name: "workspace_status",
        title: "Read workspace status",
        toolset: "core",
        description:
            "Read status by sections (default ['overview'] with stateVersion; discover/backend/cubemx run only on request).",
        methods: [
            "workspace.status",
            "context.get",
            "config.get",
            "project.discover",
            "openocd.check",
            "build.status",
            "flash.permission",
            "variables.write.permission",
            "cubemx.permission",
            "rtt.input.permission",
            "memory.source.get",
            "sampling.status",
            "rtt.status",
            "debug.status",
            "rtos.status",
            "chart.panels.list",
            "chart.history.status",
            "watch.list",
            "cubemx.detect"
        ],
        inputSchema: object({
            sections: {
                type: "array",
                minItems: 1,
                uniqueItems: true,
                items: str("", { enum: [...WORKSPACE_STATUS_SECTIONS] })
            },
            panelId,
            resolveOpenOcd: bool()
        }),
        resolveMethod: () => "workspace.status",
        request: (args) => {
            const sections = args.sections?.length ? args.sections : ["overview"];
            const hasProbe = sections.some((s) => s === "discover" || s === "backend" || s === "cubemx");
            return {
                method: "workspace.status",
                params: {
                    sections,
                    ...(args.panelId !== undefined ? { panelId: args.panelId } : {}),
                    ...(args.resolveOpenOcd !== undefined ? { resolveOpenOcd: args.resolveOpenOcd } : {})
                },
                ...(hasProbe ? { timeoutMs: 60000 } : {})
            };
        }
    },
    {
        name: "workspace_config",
        title: "Update workspace config",
        toolset: "core",
        description:
            "Update bindings, memorySource, svdHash, debugSession, resetPermissions, or settings (bare or emberprobe.* keys).",
        methods: [
            "workspace.config",
            "config.set",
            "memory.source.set",
            "svd.bind",
            "debug.select",
            "flash.permission",
            "variables.write.permission",
            "cubemx.permission",
            "rtt.input.permission"
        ],
        mutates: true,
        cancellable: true,
        inputSchema: object({
            elf: str(),
            mcu: str(),
            debugger: str(),
            svd: str(),
            svdHash: str("", { pattern: "^(?:[a-f0-9]{64})?$" }),
            iocPath: str(),
            memorySource: str(),
            adapterSpeedKhz: int("", 0, 2147483647),
            transport: str("", { enum: ["auto", "swd", "jtag", "hla_swd", "hla_jtag"] }),
            probeSerial: str(),
            debugSession: object({
                sessionId: str(),
                serverGroup: str(),
                targetProcessor: int("", 0, 31)
            }),
            resetPermissions: {
                type: "array",
                minItems: 1,
                uniqueItems: true,
                items: str("", { enum: ["flash", "variables", "cubemx", "rtt", "all"] })
            },
            settings: { type: "object", additionalProperties: true }
        }),
        resolveMethod: () => "workspace.config",
        request: (args) => {
            if (!Object.keys(args || {}).length) {
                throw Object.assign(new Error("Provide at least one configuration field to update"), {
                    code: "INVALID_PARAMS"
                });
            }
            if (args.settings !== undefined && !Object.keys(args.settings || {}).length) {
                throw Object.assign(new Error("settings must contain at least one key"), {
                    code: "INVALID_PARAMS"
                });
            }
            return { method: "workspace.config", params: args, timeoutMs: 120000 };
        }
    },
    {
        name: "project_build",
        title: "Build project",
        toolset: "core",
        description: "Save workspace files, run IDE/CMake build, refresh ELF, return stage/exitCode/diagnosticTail.",
        methods: ["project.build"],
        destructive: true,
        cancellable: true,
        inputSchema: object({
            directory: str("Workspace-relative project directory (. for root)", { minLength: 1, maxLength: 512 }),
            preset: str("", { pattern: CMAKE_PRESET.source })
        }),
        resolveMethod: () => "project.build",
        request: (args) => ({ method: "project.build", params: args, timeoutMs: 900000 })
    }
];

module.exports = { WORKSPACE_TOOLS, WORKSPACE_STATUS_SECTIONS };
