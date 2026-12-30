"use strict";

// Pack only dense, successful scalar frames with a stable schema. Leave sparse frames,
// diagnostics, runtime objects and timestamped samples on the ordinary clone path.
function packFrames(frames) {
    const first = frames?.[0]?.samples;
    if (!Array.isArray(first) || !first.length || frames.length * first.length < 32 || first.length > 32) return null;
    const columns = Array.from(first, (sample) => ({ name: sample?.name, size: sample?.bytes?.length }));
    if (columns.some((column) => typeof column.name !== "string" || !column.size || column.size > 8)) return null;
    const stride = columns.reduce((sum, column) => sum + 1 + column.size, 0);
    const data = new Uint8Array(stride * frames.length);
    const times = new Float64Array(frames.length);
    let offset = 0;
    for (let i = 0; i < frames.length; i++) {
        const frame = frames[i];
        if (!frame) return null;
        const { t, samples } = frame;
        if (
            Object.keys(frame).length !== 2 ||
            !Array.isArray(samples) ||
            samples.length !== columns.length ||
            !Number.isFinite(t)
        )
            return null;
        times[i] = t;
        for (let j = 0; j < samples.length; j++) {
            const sample = samples[j];
            const column = columns[j];
            if (
                !sample ||
                Object.keys(sample).length !== 5 ||
                sample.name !== column.name ||
                sample.failed !== false ||
                !(sample.bytes instanceof Uint8Array) ||
                sample.bytes.length !== column.size ||
                typeof sample.graph !== "boolean" ||
                typeof sample.sidebar !== "boolean"
            )
                return null;
            data[offset++] = Number(sample.graph) + 2 * Number(sample.sidebar);
            data.set(sample.bytes, offset);
            offset += column.size;
        }
    }
    return { columns, data, times };
}

function unpackFrames({ columns, data, times }) {
    let offset = 0;
    const frames = [];
    for (const t of times) {
        const samples = [];
        for (const { name, size } of columns) {
            const flags = data[offset++];
            const bytes = data.subarray(offset, offset + size);
            offset += size;
            samples.push({ name, bytes, failed: false, graph: !!(flags & 1), sidebar: !!(flags & 2) });
        }
        frames.push({ t, samples });
    }
    return frames;
}

module.exports = { packFrames, unpackFrames };
