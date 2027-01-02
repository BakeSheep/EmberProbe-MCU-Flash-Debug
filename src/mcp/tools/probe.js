"use strict";
const { str, int, bool, strings, object } = require("./common");

const PROBE_TOOLS = [
    {
        name: "probe_list",
        title: "List probes",
        toolset: "core",
        description: "List probes/endpoints; scanTargets=true reads connected target chip identities.",
        methods: ["probe.list", "probe.scan.targets"],
        cancellable: (args) => args?.scanTargets === true,
        inputSchema: object({
            family: str("!scanTargets"),
            vidPid: {
                type: "array",
                description: "!scanTargets",
                maxItems: 16,
                items: { type: "array", items: int("", 0, 65535), minItems: 2, maxItems: 2 }
            },
            scanTargets: bool("read chips"),
            deviceId: str("scanTargets", { minLength: 1, maxLength: 512 })
        }),
        resolveMethod: (args) => (args?.scanTargets === true ? "probe.scan.targets" : "probe.list"),
        request: (args) => {
            if (args.scanTargets === true) {
                if (args.family !== undefined || args.vidPid !== undefined) {
                    throw Object.assign(new Error("probe_list(scanTargets=true) does not accept family or vidPid"), {
                        code: "INVALID_PARAMS"
                    });
                }
                return {
                    method: "probe.scan.targets",
                    params: args.deviceId ? { deviceId: args.deviceId } : {},
                    timeoutMs: 60000
                };
            }
            if (args.deviceId !== undefined) {
                throw Object.assign(new Error("deviceId applies only when scanTargets is true"), {
                    code: "INVALID_PARAMS"
                });
            }
            const params = {};
            if (args.family !== undefined) params.family = args.family;
            if (args.vidPid !== undefined) params.vidPid = args.vidPid;
            return { method: "probe.list", params };
        }
    },
    {
        name: "probe_select",
        title: "Select probe",
        toolset: "core",
        description: "Select probe by deviceId; rebindTarget=true re-verifies target after PROBE_TARGET_MISMATCH.",
        methods: ["probe.select"],
        mutates: true,
        inputSchema: object({
            deviceId: str("", { minLength: 1, maxLength: 512 }),
            rebindTarget: bool()
        }),
        resolveMethod: () => "probe.select",
        request: (args) => {
            if (!args.deviceId && args.rebindTarget !== true) {
                throw Object.assign(new Error("Provide deviceId or rebindTarget: true"), {
                    code: "PROBE_SELECTION_INVALID"
                });
            }
            return {
                method: "probe.select",
                params: {
                    ...(args.deviceId ? { deviceId: args.deviceId } : {}),
                    ...(args.rebindTarget === true ? { rebindTarget: true } : {})
                }
            };
        }
    },
    {
        name: "chip_read",
        title: "Read chip",
        toolset: "core",
        description: "Read core, device ID, Flash size, link and run state via probe.",
        methods: ["chip.read"],
        hardware: true,
        inputSchema: object({
            sections: {
                type: "array",
                minItems: 1,
                uniqueItems: true,
                items: str("", { enum: ["identity", "debug", "runtime"] })
            },
            fields: strings("", { minItems: 1 })
        }),
        resolveMethod: () => "chip.read",
        request: (args) => {
            if (Array.isArray(args.sections) && !args.sections.length) {
                throw Object.assign(new Error("sections must contain at least one section"), {
                    code: "INVALID_PARAMS"
                });
            }
            return {
                method: "chip.read",
                params: {
                    sections: args.sections || (args.fields?.length ? [] : ["identity"]),
                    fields: args.fields || []
                }
            };
        }
    },
    {
        name: "fault_read",
        title: "Read fault",
        toolset: "core",
        description: "Read Cortex-M fault registers, symbolized PC and hung-target samples.",
        methods: ["fault.read"],
        hardware: true,
        inputSchema: object(),
        resolveMethod: () => "fault.read",
        request: () => ({ method: "fault.read" })
    },
    {
        name: "target_control",
        title: "Control target",
        toolset: "core",
        description: "Pause, continue or reset target without debug session (after chip_read).",
        methods: ["target.control"],
        destructive: true,
        hardware: true,
        inputSchema: object({ action: str("", { enum: ["pause", "continue", "reset"] }) }, ["action"]),
        resolveMethod: () => "target.control",
        request: (args) => ({ method: "target.control", params: { action: args.action } })
    }
];

module.exports = { PROBE_TOOLS };
