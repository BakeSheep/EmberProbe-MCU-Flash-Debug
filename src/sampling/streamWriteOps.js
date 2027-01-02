"use strict";

const { verifyWritePreconditions } = require("../writePreconditions");

const ALLOWED_SCALAR_BYTES = new Set([1, 2, 4]);

/**
 * Validates and normalizes scalar write requests (1/2/4 B naturally aligned; avoids torn 64-bit online writes).
 * @param {Array<{ name?: string, address?: number, bytes?: Uint8Array | Buffer }>} items
 * @param {{ maxItems?: number, errorCode?: string, label?: string }} [options]
 */
function validateScalarWriteItems(
    items,
    { maxItems = 64, errorCode = "UNSUPPORTED_WRITE_ITEM", label = "write" } = {}
) {
    if (items.length > maxItems) {
        throw Object.assign(new Error(`At most ${maxItems} variables can be written at once`), {
            code: "INVALID_PARAMS"
        });
    }
    return items.map((item, idx) => {
        const addr = item?.address;
        const bytes = item?.bytes ? Buffer.from(item.bytes) : null;
        const size = bytes ? bytes.length : 0;
        const align = size;
        if (
            !item?.name ||
            !Number.isInteger(addr) ||
            addr < 0 ||
            addr + size > 0x100000000 ||
            !ALLOWED_SCALAR_BYTES.has(size) ||
            addr % align !== 0
        ) {
            throw Object.assign(new Error(`Unsupported ${label} item: ${item?.name || idx}`), {
                code: errorCode
            });
        }
        return { name: item.name, size, address: addr >>> 0, bytes };
    });
}

/**
 * Executes a guarded read-before / write / read-after transaction with precondition and epoch verification.
 * @param {{
 *   plan: Array<{ name: string, size: number, address: number, bytes: Buffer }>,
 *   preconditions: Array<any>,
 *   readMemory: (address: number, size: number) => Promise<Buffer>,
 *   writeMemory: (address: number, bytes: Buffer) => Promise<void>,
 *   assertCurrent: () => void,
 *   clock: { now: () => number },
 *   swdFaultCodes?: Set<string> | string[],
 *   writeFailedError?: (message: string) => Error
 * }} params
 */
async function executeVerifiedWriteTransaction({
    plan,
    preconditions,
    readMemory,
    writeMemory,
    assertCurrent,
    clock,
    swdFaultCodes = new Set(["SWD_FAULT", "NEARDAP_SWD_FAULT", "XRDAP_ITEM"]),
    writeFailedError = (message) => Object.assign(new Error(message), { code: "WRITE_FAILED", retryable: false })
}) {
    const isFault = (error) =>
        swdFaultCodes instanceof Set
            ? swdFaultCodes.has(error?.code)
            : Array.isArray(swdFaultCodes) && swdFaultCodes.includes(error?.code);
    const progress = plan.map(({ name, size }) => ({ name, remaining: size, state: "notWritten" }));
    const writtenCount = () => progress.filter((item) => item.state === "written").length;
    const verify = async () => {
        assertCurrent();
        await verifyWritePreconditions(
            preconditions,
            async (address, size) => {
                assertCurrent();
                return readMemory(address, size);
            },
            writtenCount()
        );
        assertCurrent();
    };
    const readStatic = async (entry) => {
        assertCurrent();
        try {
            const bytes = await readMemory(entry.address, entry.size);
            assertCurrent();
            return { name: entry.name, bytes };
        } catch (error) {
            if (isFault(error)) return { name: entry.name, bytes: null };
            throw error;
        }
    };
    const readSamples = async () => {
        const t = clock.now();
        const out = [];
        for (const entry of plan) {
            out.push({ ...(await readStatic(entry)), t });
        }
        return out;
    };

    try {
        assertCurrent();
        if (preconditions.length) await verify();
        const before = await readSamples();
        if (before.some(({ bytes }) => !bytes)) {
            throw writeFailedError("Could not read all variables before writing");
        }
        for (let i = 0; i < plan.length; i++) {
            if (preconditions.length) await verify();
            assertCurrent();
            progress[i].state = "unknown";
            await writeMemory(plan[i].address, plan[i].bytes);
            progress[i].remaining = 0;
            progress[i].state = "written";
        }
        assertCurrent();
        const after = await readSamples();
        if (preconditions.length) await verify();
        assertCurrent();
        return { before, after, halted: false };
    } catch (error) {
        const writtenItems = writtenCount();
        const resultUnknown = progress.some((item) => item.state === "unknown");
        error.retryable = false;
        error.details = {
            ...error.details,
            written: writtenItems > 0 ? true : resultUnknown ? null : false,
            writtenItems,
            totalItems: plan.length,
            resultUnknown,
            results: progress.map(({ name, state }) => ({ name, state })),
            verified: false
        };
        throw error;
    }
}

module.exports = {
    ALLOWED_SCALAR_BYTES,
    validateScalarWriteItems,
    executeVerifiedWriteTransaction
};
