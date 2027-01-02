"use strict";
const { str, int, bool, panelId, object } = require("./common");

const WORKSPACE_STATUS_SECTIONS = Object.freeze([
    "overview",
    "config",
    "capabilities",
    "permissions",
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
        methods: ["workspace.status"],
        inputSchema: object({
            sections: {
                type: "array",
                minItems: 1,
                uniqueItems: true,
                items: str("", { enum: [...WORKSPACE_STATUS_SECTIONS] })
            },
            panelId,
            resolveOpenOcd: bool("config")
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
        methods: ["workspace.config"],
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
            settings: {
                type: "object",
                description: "Keys from workspace_status(config)",
                additionalProperties: true
            }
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
        name: "workspace_sync",
        title: "Sync workspace",
        toolset: "core",
        description: "Save dirty workspace IDE buffers and/or reload the ELF index after an external build.",
        methods: ["workspace.sync"],
        mutates: true,
        inputSchema: object({
            saveDocuments: bool("Save dirty files (default false)"),
            refreshElf: bool("Reload ELF index (default true)")
        }),
        resolveMethod: () => "workspace.sync",
        request: (args) => {
            const saveDocuments = args.saveDocuments === true;
            const refreshElf = args.refreshElf !== false;
            if (!saveDocuments && !refreshElf) {
                throw Object.assign(new Error("Enable saveDocuments, refreshElf, or both"), {
                    code: "INVALID_PARAMS"
                });
            }
            return { method: "workspace.sync", params: { saveDocuments, refreshElf }, timeoutMs: 60000 };
        }
    }
];

module.exports = { WORKSPACE_TOOLS, WORKSPACE_STATUS_SECTIONS };
