"use strict";

const {
    HEADER_BYTES,
    DESCRIPTOR_BYTES,
    MODES,
    MAX_SNAPSHOT_BYTES,
    validateTargetRequest,
    decodeHeader,
    decodeDescriptor,
    assertIdentity,
    assertExpectedDescriptor
} = require("./rttTarget");

const MAX_DESCRIPTORS = 64;
const MAX_POLL_BYTES = 512;
const MAX_INPUT_BYTES = 1024;
const SRAM_START = 0x20000000;
const SRAM_END = 0x40000000;

function error(code, message, details = {}) {
    return Object.assign(new Error(message), { code, details, retryable: false });
}

function memoryRangeAllowed(address, size, ranges) {
    return (
        Number.isSafeInteger(address) &&
        address > 0 &&
        address + size <= 0x100000000 &&
        ((address >= SRAM_START && address + size <= SRAM_END) ||
            ranges.some(({ start, end }) => address >= start && address + size <= end))
    );
}

function channelInfo({ index, size, flags, mode }, name = "") {
    return { index, name, size, flags, mode };
}

// Ranges originate in the host's selected ELF. With an explicit address and no ELF, Cortex-M SRAM suffices.
async function transactXrDapRtt(request, memory) {
    const { operation, block, channels, channel, mode, ranges = [] } = request;
    if (operation === "stop") return {};
    if (operation === "setMode") validateTargetRequest(request);
    else validateTargetRequest({ ...request, operation: "snapshot", channels: channels || [] });
    let readBytes = 0;
    const read = async (address, size) => {
        if (!memoryRangeAllowed(address, size, ranges))
            throw error("RTT_INVALID_LAYOUT", "RTT address is outside verified RAM");
        readBytes += size;
        if (readBytes > MAX_SNAPSHOT_BYTES)
            throw error("RTT_TARGET_BUDGET_EXCEEDED", "XR-DAP RTT read exceeded its byte budget");
        return memory.read(address, size);
    };
    const headerAt = async () => decodeHeader(await read(block.address, HEADER_BYTES), block.address);
    let header;
    try {
        header = await headerAt();
    } catch (failure) {
        if (
            operation === "start" &&
            failure.code === "RTT_INVALID_LAYOUT" &&
            memoryRangeAllowed(block.address, HEADER_BYTES, ranges) &&
            /identifier/.test(failure.message)
        )
            failure.retryable = true;
        throw failure;
    }
    if (header.upCount + header.downCount > MAX_DESCRIPTORS)
        throw error("RTT_INVALID_LAYOUT", "XR-DAP RTT control block has too many descriptors");
    const descriptorAt = async (index, direction = "up") => {
        const down = direction === "down";
        if (!Number.isInteger(index) || index < 0 || index >= (down ? header.downCount : header.upCount))
            throw error("RTT_INVALID_CHANNEL", `RTT ${direction}-channel ${index} is not configured`);
        const address = header.address + HEADER_BYTES + (index + (down ? header.upCount : 0)) * DESCRIPTOR_BYTES;
        const descriptor = decodeDescriptor(await read(address, DESCRIPTOR_BYTES), header, index, direction);
        if (!memoryRangeAllowed(descriptor.bufferAddress, descriptor.size, ranges))
            throw error("RTT_INVALID_LAYOUT", "RTT ring buffer is outside verified RAM");
        return descriptor;
    };
    const confirmHeader = async () => {
        const current = await headerAt();
        if (current.upCount !== header.upCount || current.downCount !== header.downCount)
            throw error("RTT_IDENTITY_CHANGED", "RTT channel counts changed");
    };
    if (operation === "start" || operation === "channels") {
        const readChannels = async (count, direction) => {
            const result = [];
            // Read the descriptor table in bounded blocks. Only dereference short names inside RAM.
            if (!count) return result;
            const start =
                header.address + HEADER_BYTES + (direction === "down" ? header.upCount * DESCRIPTOR_BYTES : 0);
            const table = await read(start, count * DESCRIPTOR_BYTES);
            for (let index = 0; index < count; index++) {
                try {
                    const descriptor = decodeDescriptor(
                        table.subarray(index * DESCRIPTOR_BYTES),
                        header,
                        index,
                        direction
                    );
                    if (!memoryRangeAllowed(descriptor.bufferAddress, descriptor.size, ranges)) continue;
                    const { nameAddress } = descriptor;
                    const raw =
                        nameAddress && memoryRangeAllowed(nameAddress, 16, ranges) ? await read(nameAddress, 16) : null;
                    const nul = raw?.indexOf(0);
                    result.push(
                        channelInfo(descriptor, raw ? raw.subarray(0, nul < 0 ? raw.length : nul).toString("utf8") : "")
                    );
                } catch (failure) {
                    if (!["RTT_CHANNEL_UNINITIALIZED", "RTT_INVALID_LAYOUT"].includes(failure.code)) throw failure;
                }
            }
            return result;
        };
        const up = await readChannels(header.upCount, "up");
        const down = await readChannels(header.downCount, "down");
        await confirmHeader();
        return { channels: { up, down } };
    }
    if (operation === "snapshot") {
        const observed = [];
        for (const index of channels) observed.push(await descriptorAt(index));
        await confirmHeader();
        return {
            snapshot: {
                address: header.address,
                upCount: header.upCount,
                downCount: header.downCount,
                channels: observed,
                targetEpoch: memory.epoch
            }
        };
    }
    if (operation === "setMode") {
        const before = await descriptorAt(channel);
        assertExpectedDescriptor(before, request.expected);
        const flags = ((before.flags & 0xfffffffc) | MODES.indexOf(mode)) >>> 0;
        if (flags === before.flags) return { channel: before, changed: false };
        await confirmHeader();
        const current = await descriptorAt(channel);
        assertIdentity(before, current);
        if (current.flags !== before.flags) throw error("RTT_VALUE_CHANGED", "RTT Flags changed before writing");
        await memory.writeWord(current.descriptorAddress + 20, flags);
        const after = await descriptorAt(channel);
        assertIdentity(current, after);
        if (after.flags !== flags) throw error("RTT_READBACK_MISMATCH", "RTT Flags read-back did not match");
        return { channel: after, changed: true };
    }
    if (operation === "poll") {
        if (channels.length !== 1) throw error("RTT_INVALID_CHANNEL", "XR-DAP RTT polls one channel at a time");
        const output = [];
        for (const index of channels) {
            const descriptor = await descriptorAt(index);
            const size = Math.min(descriptor.usedBytes, Math.floor(MAX_POLL_BYTES / channels.length));
            if (!size) continue;
            const { bufferAddress, readOffset } = descriptor;
            const first = Math.min(size, descriptor.size - readOffset);
            const bytes = await read(bufferAddress + readOffset, first);
            const data = first === size ? bytes : Buffer.concat([bytes, await read(bufferAddress, size - first)]);
            await confirmHeader();
            const current = await descriptorAt(index);
            assertIdentity(descriptor, current);
            if (current.readOffset !== readOffset || current.usedBytes < size)
                throw error("RTT_IDENTITY_CHANGED", "RTT up-channel offsets changed before consuming input");
            await memory.writeWord(current.descriptorAddress + 16, (readOffset + size) % current.size);
            output.push({ index, data });
        }
        return { output, targetEpoch: memory.epoch };
    }
    if (operation === "input") {
        const input = Buffer.from(request.data);
        if (input.length > MAX_INPUT_BYTES) throw error("RTT_WRITE_TOO_LARGE", "XR-DAP RTT input is too large");
        const descriptor = await descriptorAt(channel, "down");
        if (input.length > descriptor.capacity - descriptor.usedBytes)
            throw error("RTT_INPUT_BUSY", "The RTT down buffer has insufficient space");
        if (!input.length) return { bytesWritten: 0 };
        const { bufferAddress, writeOffset, size } = descriptor;
        const first = Math.min(input.length, size - writeOffset);
        const verifyDescriptor = async () => {
            await confirmHeader();
            const current = await descriptorAt(channel, "down");
            assertIdentity(descriptor, current);
            if (current.writeOffset !== writeOffset || input.length > current.capacity - current.usedBytes)
                throw error("RTT_IDENTITY_CHANGED", "RTT down-channel offsets changed before publishing input");
            return current;
        };
        await verifyDescriptor();
        await memory.write(bufferAddress + writeOffset, input.subarray(0, first));
        if (first < input.length) await memory.write(bufferAddress, input.subarray(first));
        const current = await verifyDescriptor();
        await memory.writeWord(current.descriptorAddress + 12, (writeOffset + input.length) % size);
        return { bytesWritten: input.length };
    }
    throw error("RTT_ACCESS_UNSUPPORTED", "Unknown XR-DAP RTT operation");
}

module.exports = { transactXrDapRtt };
