"use strict";
const { str, int, bool, strings, object, confirmation } = require("./common");

const PERIPHERAL_TOOLS = [
    {
        name: "svd_list",
        title: "List SVD library",
        toolset: "core",
        description: "List local SVD entries and binding (bind via workspace_config.svdHash).",
        methods: ["svd.list"],
        inputSchema: object({ start: int("", 0), count: int("", 1, 100) }),
        resolveMethod: () => "svd.list",
        request: (args) => ({ method: "svd.list", params: args })
    },
    {
        name: "svd_download",
        title: "Download official SVD",
        toolset: "core",
        description: "Download official CMSIS-Pack SVD; pass device/acceptLicense for non-interactive use.",
        methods: ["svd.download"],
        mutates: true,
        openWorld: true,
        cancellable: true,
        inputSchema: object({ device: str(), acceptLicense: bool() }),
        resolveMethod: () => "svd.download",
        request: (args) => ({ method: "svd.download", params: args, timeoutMs: 300000 })
    },
    {
        name: "peripherals_list",
        title: "List SVD peripherals",
        toolset: "core",
        description: "Page SVD registers via nextStart. Set includeFields for bit details.",
        methods: ["peripherals.list"],
        inputSchema: object({
            query: str(),
            peripheral: str(),
            start: int("", 0, 10000000),
            count: int("", 1, 200),
            includeFields: bool()
        }),
        resolveMethod: () => "peripherals.list",
        request: (args) => ({ method: "peripherals.list", params: { start: 0, includeFields: false, ...args } })
    },
    {
        name: "peripherals_read",
        title: "Read peripheral registers",
        toolset: "core",
        description: "Read registers during sampling/debug. includeFields decodes bits. partial keeps errors.",
        methods: ["peripherals.read"],
        hardware: true,
        inputSchema: object(
            { partial: bool(), includeFields: bool(), targets: strings("", { minItems: 1, maxItems: 64 }) },
            ["targets"]
        ),
        resolveMethod: () => "peripherals.read",
        request: (args) => ({
            method: "peripherals.read",
            params: { includeFields: args.targets.some((t) => t.split(".").length > 2), ...args }
        })
    },
    {
        name: "peripherals_write",
        title: "Write peripheral registers",
        toolset: "core",
        description: "Write read-write SVD registers/fields with readback.",
        methods: ["peripherals.write"],
        confirm: true,
        destructive: true,
        hardware: true,
        inputSchema: object(
            {
                writes: {
                    type: "array",
                    minItems: 1,
                    maxItems: 64,
                    items: object({ target: str(), value: { type: ["string", "number"] } }, ["target", "value"])
                },
                confirmationId: confirmation.confirmationId
            },
            ["writes"]
        ),
        resolveMethod: () => "peripherals.write",
        request: (args) => ({
            method: "peripherals.write",
            params: { writes: args.writes.map((item) => ({ target: item.target, value: String(item.value) })) }
        })
    }
];

module.exports = { PERIPHERAL_TOOLS };
