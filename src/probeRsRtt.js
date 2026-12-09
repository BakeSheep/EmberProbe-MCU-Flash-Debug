"use strict";

const { validateTargetRequest } = require("./rttTarget");

const OPERATIONS = new Set(["start", "channels", "poll", "pollBatch", "send", "snapshot", "setMode", "stop"]);
const mutation = new Set(["send", "setMode"]);
const knownRejections = new Set(["RTT_INPUT_BUSY", "RTT_UNKNOWN_CHANNEL", "RTT_INVALID_MODE", "RTT_VALUE_CHANGED"]);

async function rttControl(session, request) {
    const { operation, block, channel, count, bytes, channels, mode } = request || {};
    if (!OPERATIONS.has(operation))
        throw Object.assign(new Error("Invalid native RTT operation"), { code: "RTT_INVALID_OPERATION" });
    // GDB pause, continue and step invalidate sampling snapshots while keeping the same RTT control block.
    const epoch = session.rttTargetEpoch;
    session.assertRttCurrent(epoch);
    if (operation !== "start" && operation !== "stop" && session.rttEpoch !== epoch)
        throw Object.assign(new Error("RTT belongs to an old target attachment"), { code: "LIVE_READ_CANCELLED" });
    if (operation === "start" || operation === "stop") session.rttEpoch = undefined;
    if (operation === "snapshot" || operation === "setMode") {
        validateTargetRequest(request);
        if (block.address !== session.rttAddress)
            throw Object.assign(new Error("RTT control block changed"), { code: "RTT_IDENTITY_CHANGED" });
    }
    const command = {
        operation,
        ...(operation === "start" ? { address: block?.address, size: block?.size, exact: block?.exact === true } : {}),
        ...(operation === "poll" ? { channel, count } : {}),
        ...(operation === "send" ? { channel, bytes } : {}),
        ...(operation === "snapshot" || operation === "pollBatch" ? { channels } : {}),
        ...(operation === "setMode" ? { channel, mode } : {})
    };
    try {
        const result = await session.client.request("rtt", command);
        session.assertRttCurrent(epoch);
        if (operation === "start") {
            const address = result?.address;
            if (
                !Number.isSafeInteger(address) ||
                address <= 0 ||
                address > 0xffffffff ||
                address % 4 ||
                (block?.exact && address !== block.address)
            )
                throw Object.assign(new Error("Invalid native RTT control block address"), {
                    code: "RTT_INVALID_LAYOUT"
                });
            session.rttAddress = address;
            session.rttEpoch = epoch;
        }
        if (operation === "snapshot") result.snapshot.targetEpoch = session.targetEpoch;
        return result;
    } catch (error) {
        if (operation === "start" && error.code === "RTT_CONTROL_BLOCK_NOT_FOUND") error.retryable = true;
        if (mutation.has(operation) && !knownRejections.has(error.code))
            error.details = { ...error.details, resultUnknown: true };
        throw error;
    }
}

module.exports = { rttControl };
