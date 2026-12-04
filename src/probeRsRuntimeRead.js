"use strict";

const { RuntimeObjectReader, RUNTIME_CYCLE_BYTES, RUNTIME_CYCLE_READS } = require("./services/runtimeObjectReader");

async function readRuntimeItem(item, guard, budget, session, plans) {
    const read = async (ranges) => {
        guard();
        const blocks = await session.readRuntimeRanges(ranges, budget.deadline);
        guard();
        return blocks;
    };
    const plan = plans?.get(item) || null;
    let prefetched = null;
    if (plan?.length) {
        const bytes = plan.reduce((sum, entry) => sum + entry.size * (entry.descriptor ? 2 : 1), 0);
        const commands = plan.reduce((sum, entry) => sum + (entry.descriptor ? 2 : 1), 0);
        if (
            budget.bytes + bytes <= (budget.maxBytes || RUNTIME_CYCLE_BYTES) &&
            budget.commands + commands <= (budget.maxReads || RUNTIME_CYCLE_READS)
        ) {
            try {
                const blocks = await read(plan);
                prefetched = plan.map((entry, index) => ({ address: entry.address, bytes: blocks[index] }));
            } catch (error) {
                // A failed batch may already have read part of its plan.
                budget.bytes += plan.reduce((sum, entry) => sum + entry.size, 0);
                budget.commands += plan.length;
                plans.delete(item);
                if (!error.code?.startsWith("LIVE_")) throw error;
            }
        }
    }
    const reader = new RuntimeObjectReader(
        item,
        async (address, size) => (await read([{ address, size }]))[0],
        guard,
        budget,
        { clock: session.clock, prefetched, readMany: read }
    );
    try {
        const tree = await reader.sample();
        if (plans) plans.set(item, reader.reads);
        return tree;
    } catch (error) {
        if (!prefetched || error.code !== "LIVE_READ_BUDGET_EXCEEDED" || !reader.prefetchStale()) throw error;
        guard();
        plans?.delete(item);
        return readRuntimeItem(item, guard, budget, session, plans);
    }
}

async function readRuntimeObjects(items, t, guard, budget, session) {
    const plans = (session._runtimePlans ||= new WeakMap());
    const samples = [];
    for (const item of items) {
        guard();
        try {
            if (!session.capabilities.runtimeRead)
                throw Object.assign(new Error("Update the probe-rs helper to read runtime objects"), {
                    code: "LIVE_LAYOUT_UNSUPPORTED"
                });
            samples.push({
                name: item.name,
                runtimeTree: await readRuntimeItem(item, guard, budget, session, plans),
                t
            });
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
