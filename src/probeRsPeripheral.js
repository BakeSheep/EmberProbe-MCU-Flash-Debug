"use strict";

const { validatePeripheralRequest } = require("./memoryWrite");

function failure(code, message, i18nKey) {
    return Object.assign(new Error(message), { code, i18nKey, retryable: false });
}

function isByteArray(bytes, length) {
    return (
        Array.isArray(bytes) &&
        bytes.length === length &&
        bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    );
}

async function peripheralTransaction(session, request, timeoutMs) {
    if (!session.capabilities.peripherals)
        throw failure("PERIPHERAL_ACCESS_UNSUPPORTED", "Update the probe-rs helper to access registers");
    const { reads, writes, endian } = validatePeripheralRequest(request);
    if (
        endian !== "little" ||
        writes.length > 1 ||
        [...reads, ...writes].some(({ address, size }) => address < 0x40000000 || address + size > 0x60000000)
    )
        throw failure(
            "PERIPHERAL_ACCESS_UNSUPPORTED",
            "probe-rs supports little-endian registers in the Cortex-M peripheral address range",
            "backend.nativePeripheralRange"
        );
    const epoch = request?.expectedTargetEpoch ?? session.targetEpoch;
    session.assertReadCurrent(epoch);
    const deadline = session.clock.now() + Math.min(5000, Math.max(1, Number(timeoutMs) || 5000));
    const schema = reads.map(({ address, size }) => ({ address, count: size }));
    const run = (method, params) => {
        session.assertReadCurrent(epoch);
        const remaining = deadline - session.clock.now();
        if (remaining <= 0) throw failure("LIVE_READ_BUDGET_EXCEEDED", "Peripheral transaction timed out");
        return session.client.request(method, params, remaining);
    };
    const output = { reads: [], writes: [] };
    if (schema.length) {
        const bytes = await run("peripheralRead", schema);
        session.assertReadCurrent(epoch);
        if (
            !isByteArray(
                bytes,
                schema.reduce((sum, range) => sum + range.count, 0)
            )
        )
            throw new Error("Native peripheral read returned invalid bytes");
        let offset = 0;
        output.reads = schema.map(({ count }) => {
            const value = bytes.slice(offset, offset + count);
            offset += count;
            return value;
        });
    }
    if (!writes.length) return output;
    const { address, size, bytes, expected } = writes[0];
    const pending = run("peripheralWrite", { range: { address, count: size }, bytes, expected });
    try {
        const result = await pending;
        if (result?.changed === true)
            throw failure("PERIPHERAL_VALUE_CHANGED", "Peripheral register changed before writing");
        if (
            result?.bytesWritten !== size ||
            !(isByteArray(result.readBack, size) || typeof result.readBackError === "string")
        )
            throw new Error("Native peripheral write returned an invalid acknowledgment");
        output.writes.push(result);
        return output;
    } catch (error) {
        error.retryable = false;
        if (error.code !== "PERIPHERAL_VALUE_CHANGED" && error.details?.resultUnknown !== false)
            error.details = { ...error.details, attempted: address, resultUnknown: true };
        throw error;
    }
}

module.exports = { peripheralTransaction };
