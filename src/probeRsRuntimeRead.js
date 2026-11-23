"use strict";

const { RuntimeObjectReader } = require("./services/runtimeObjectReader");

async function readRuntimeObjects(items, t, guard, budget, session) {
    const samples = [];
    for (const item of items) {
        guard();
        try {
            if (!session.capabilities.runtimeRead)
                throw Object.assign(new Error("Update the probe-rs helper to read runtime objects"), {
                    code: "LIVE_LAYOUT_UNSUPPORTED"
                });
            const read = async (ranges) => {
                guard();
                const blocks = await session.readRuntimeRanges(ranges, budget.deadline);
                guard();
                return blocks;
            };
            const reader = new RuntimeObjectReader(
                item,
                async (address, size) => (await read([{ address, size }]))[0],
                guard,
                budget,
                { clock: session.clock, readMany: read }
            );
            samples.push({ name: item.name, runtimeTree: await reader.sample(), t });
        } catch (error) {
            guard();
            if (!error.code?.startsWith("LIVE_")) throw error;
            samples.push({
                name: item.name,
                bytes: null,
                diagnostic: {
                    code: error.code,
                    message: error.message,
                    ...(error.details?.reason ? { reason: error.details.reason } : {})
                },
                t
            });
        }
    }
    return samples;
}

module.exports = { readRuntimeObjects };
