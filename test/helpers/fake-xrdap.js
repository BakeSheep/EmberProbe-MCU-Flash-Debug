"use strict";

function fakeXrDap({ features = 0x7f, maxItems = 32 } = {}) {
    const memory = new Map();
    const readBatches = [];
    const writeBatches = [];
    const subscriptions = [];
    const calls = [];
    let subscription;
    const get = (address, size) =>
        Buffer.from(Array.from({ length: size }, (_, index) => memory.get(address + index) || 0));
    const put = (address, bytes) => {
        for (const [index, byte] of bytes.entries()) memory.set(address + index, byte);
    };
    const word = (address, value) => {
        const bytes = Buffer.alloc(4);
        bytes.writeUInt32LE(value >>> 0);
        put(address, bytes);
    };
    const probe = {
        available: true,
        async open(spec) {
            calls.push(["open", spec]);
            return {};
        },
        async connectSwd() {
            calls.push(["connect"]);
        },
        async info() {
            return { version: 2, features, maxItems, ringBytes: 4096 };
        },
        async readStatic(_handle, items) {
            readBatches.push(items);
            return items.map(({ addr, size }) => {
                const bytes = get(addr, size);
                return { status: 0, value: size === 4 ? bytes.readUInt32LE(0) : 0, bytes };
            });
        },
        async writeStatic(_handle, items) {
            writeBatches.push(items);
            return items.map(({ addr, bytes }) => {
                put(addr, bytes);
                return { status: 0 };
            });
        },
        async subStart(_handle, periodUs, _drop, items) {
            subscription = { periodUs, items };
            subscriptions.push(subscription);
        },
        async subPoll() {
            return {
                writtenFrames: 0,
                pendingFrames: 0,
                remainingBytes: 0,
                dropped: 0,
                skipped: 0,
                ringBytes: 4096,
                suggestedWaitMs: 10,
                samplingOnProbe: !!subscription
            };
        },
        async subStop() {
            subscription = null;
        },
        async close() {
            calls.push(["close"]);
        }
    };
    return { probe, readBatches, writeBatches, calls, subscriptions, get, put, word };
}

module.exports = { fakeXrDap };
