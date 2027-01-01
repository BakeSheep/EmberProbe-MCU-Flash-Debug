"use strict";

const due = (div, tick) => div === 1 || (div > 1 && tick % BigInt(div) === 0n);

function decodeSubscriptionValues(frame, reads) {
    const samples = [];
    for (const { name, size, first, end, offset, graphDiv, sidebarDiv } of reads) {
        const graph = due(graphDiv, frame.tick);
        const sidebar = due(sidebarDiv, frame.tick);
        if (!graph && !sidebar) continue;
        // Scalar reads already own their bytes. Only subfields need another view.
        if (end === first + 1) {
            const value = frame.values[first];
            if (!value) continue;
            const raw = value.bytes;
            const bytes = raw && (offset || size !== raw.length) ? raw.subarray(offset, offset + size) : (raw ?? null);
            samples.push({ name, bytes, failed: !raw, graph, sidebar });
            continue;
        }
        const chunks = frame.values.slice(first, end);
        if (chunks.every((chunk) => !chunk)) continue;
        const failed = !chunks.every((chunk) => chunk?.bytes);
        const whole = failed ? null : Buffer.concat(chunks.map((chunk) => chunk.bytes));
        const bytes = whole?.subarray(offset, offset + size) ?? null;
        samples.push({ name, bytes, failed, graph, sidebar });
    }
    return samples;
}

function hasMissingTick(reads, previous, next) {
    const first = previous + 1n;
    if (first >= next) return false;
    const occursInGap = (div) => {
        if (!div) return false;
        const step = BigInt(div);
        return ((first + step - 1n) / step) * step < next;
    };
    return reads.some(({ graphDiv, sidebarDiv }) => occursInGap(graphDiv) || occursInGap(sidebarDiv));
}

module.exports = { decodeSubscriptionValues, hasMissingTick };
