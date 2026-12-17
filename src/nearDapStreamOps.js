"use strict";

const { nearDapError, isSafeRereadAddr } = require("./nearDapTransport");
const {
    FW_FEAT_BIN_SELF_RECOVERY,
    FW_FEAT_STREAM_MEM_BATCH,
    FW_FEAT_STREAM_MEM_OP,
    STREAM_MEM_BATCH_MAX_OPS,
    STREAM_MEM_OP_EXPECT,
    STREAM_MEM_OP_READ,
    STREAM_MEM_OP_WRITE,
    STREAM_MIN_KEEPALIVE_MS,
    STREAM_STATUS_BUSY,
    STREAM_STATUS_OK,
    STREAM_STATUS_PARAM_ERR,
    STREAM_STATUS_SWD_FAIL,
    STREAM_STATUS_UNAVAILABLE,
    STREAM_STATUS_VALUE_MISMATCH
} = require("./nearDapProtocol");
const { preconditionSpans, verifyWritePreconditions } = require("./writePreconditions");
const { RuntimeObjectReader, RUNTIME_CYCLE_BYTES, RUNTIME_CYCLE_READS } = require("./services/runtimeObjectReader");

const ALLOWED_SCALAR_BYTES = new Set([1, 2, 4, 8]);
const DEFAULT_STREAM_KEEPALIVE_MS = 5000;
const MAX_CACHED_RUNTIME_PLANS = 64;
const INLINE_SINGLE_PERIPHERAL_READ_MAX = 6;
const INLINE_HYBRID_POLL_MIN_BUDGET_MS = 600;
const INLINE_HYBRID_FALLBACK_CODE = "NEARDAP_INLINE_HYBRID_FALLBACK";

/**
 * Validates and normalizes scalar write requests for Near-DAP (1/2/4/8 B naturally/word-aligned).
 * @param {Array<{ name?: string, address?: number, bytes?: Uint8Array | Buffer }>} items
 */
function validateWriteItems(items) {
    if (items.length > 64) {
        throw Object.assign(new Error("At most 64 variables can be written at once"), { code: "INVALID_PARAMS" });
    }
    return items.map((item, idx) => {
        const addr = item?.address;
        const bytes = item?.bytes ? Buffer.from(item.bytes) : null;
        const size = bytes ? bytes.length : 0;
        const align = size === 8 ? 4 : size;
        if (
            !item?.name ||
            !Number.isInteger(addr) ||
            addr < 0 ||
            addr + size > 0x100000000 ||
            !ALLOWED_SCALAR_BYTES.has(size) ||
            addr % align !== 0
        ) {
            throw Object.assign(new Error(`Unsupported Near-DAP write item: ${item?.name || idx}`), {
                code: "NEARDAP_UNSUPPORTED_WRITE_ITEM"
            });
        }
        return { name: item.name, size, address: addr >>> 0, bytes };
    });
}

/**
 * Returns true when an address/size pair can be executed via 1/2/4-byte naturally aligned inline stream ops.
 * @param {number} address
 * @param {number} size
 */
function isInlineMemSizeSupported(address, size) {
    if (!Number.isInteger(address) || address < 0 || !Number.isInteger(size) || size < 1) return false;
    const addr = address >>> 0;
    if (size === 1 || size === 2 || size === 4) return addr % size === 0;
    return size % 4 === 0 && addr % 4 === 0;
}

/**
 * Determines whether an active sampling session can execute a writeAndVerify transaction inline
 * over STREAM_SUBCMD_MEM_OP (0x04) without stopping the hardware stream.
 * @param {any} session
 * @param {Array<{ address: number, size: number }>} plan
 * @param {Array<{ address: number, size: number }>} preconditions
 */
function canUseInlineStreamWrite(session, plan, preconditions = []) {
    if (!session?._stream || session._inlineMemOpSupported === false) return false;
    if (typeof session.transport?.streamMemRead !== "function") return false;
    if (typeof session.transport?.streamMemWrite !== "function") return false;
    if (((session.statusInfo?.features || 0) & FW_FEAT_STREAM_MEM_OP) === 0) return false;
    for (const item of plan) {
        if (!isInlineMemSizeSupported(item.address, item.size)) return false;
    }
    if (preconditions.length) {
        for (const span of preconditionSpans(preconditions)) {
            if (!isInlineMemSizeSupported(span.address, span.bytes.length)) return false;
        }
    }
    return true;
}

/**
 * Builds a memory read/write adapter backed by transport.streamMemRead / streamMemWrite.
 * @param {any} transport
 * @param {number} memoryAp
 */
function createInlineStreamMemory(transport, memoryAp) {
    const mapInlineError = (error) => {
        if (error?.code === "NEARDAP_TARGET" && error.ack === 4) {
            return nearDapError("NEARDAP_SWD_FAULT", error.message, {
                cause: error,
                ack: error.ack,
                streamStatus: error.streamStatus
            });
        }
        return error;
    };

    const readUnit = async (addr, size) => {
        const safeReread = isSafeRereadAddr(addr, size);
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                return await transport.streamMemRead(addr, { size, apIndex: memoryAp });
            } catch (error) {
                // Retry once on transient SWD protocol/NO_ACK glitches only for safe Code/SRAM addresses;
                // never blindly re-read peripheral/MMIO registers (< 0x40000000 check).
                const transientSwd = error?.code === "NEARDAP_TARGET" && error.ack !== 4;
                if (attempt === 0 && safeReread && transientSwd) continue;
                throw error;
            }
        }
    };

    return {
        async readMemory(address, size) {
            const addr = address >>> 0;
            try {
                if (size === 1 || size === 2 || size === 4) {
                    const res = await readUnit(addr, size);
                    return res.bytes;
                }
                const out = Buffer.alloc(size);
                for (let off = 0; off < size; off += 4) {
                    const res = await readUnit((addr + off) >>> 0, 4);
                    res.bytes.copy(out, off);
                }
                return out;
            } catch (error) {
                throw mapInlineError(error);
            }
        },
        async writeMemory(address, bytes) {
            const addr = address >>> 0;
            try {
                if (bytes.length === 1 || bytes.length === 2 || bytes.length === 4) {
                    await transport.streamMemWrite(addr, bytes, { size: bytes.length, apIndex: memoryAp });
                    return;
                }
                for (let off = 0; off < bytes.length; off += 4) {
                    await transport.streamMemWrite((addr + off) >>> 0, bytes.subarray(off, off + 4), {
                        size: 4,
                        apIndex: memoryAp
                    });
                }
            } catch (error) {
                throw mapInlineError(error);
            }
        }
    };
}

/**
 * True only when an inline stream op failed cleanly before mutating any target memory because
 * the connected firmware does not implement STREAM_SUBCMD_MEM_OP.
 * @param {any} error
 */
function isInlineUnsupportedError(error) {
    if (!error || error.details?.written !== false || error.details?.resultUnknown) return false;
    return (
        error.streamStatus === STREAM_STATUS_PARAM_ERR ||
        error.streamStatus === STREAM_STATUS_UNAVAILABLE ||
        error.code === "NEARDAP_PROTOCOL"
    );
}

/**
 * Executes a guarded read-before / write / read-after transaction with precondition and epoch verification.
 * Shared by both zero-gap inline stream writes and paused SWD-bus writes.
 * @param {{
 *   plan: Array<{ name: string, size: number, address: number, bytes: Buffer }>,
 *   preconditions: Array<any>,
 *   readMemory: (address: number, size: number) => Promise<Buffer>,
 *   writeMemory: (address: number, bytes: Buffer) => Promise<void>,
 *   assertCurrent: () => void,
 *   clock: { now: () => number }
 * }} params
 */
async function executeWriteTransaction({ plan, preconditions, readMemory, writeMemory, assertCurrent, clock }) {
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
            if (error?.code === "NEARDAP_SWD_FAULT") return { name: entry.name, bytes: null };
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
            throw nearDapError("NEARDAP_WRITE_FAILED", "Could not read all Near-DAP variables before writing");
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

/**
 * Resolves the keepalive timeout to pass in STREAM_START bytes 18..19.
 * Uses 5000 ms by default on v0.2+ firmware advertising BIN_SELF_RECOVERY, or 0 on legacy firmware.
 * @param {any} session
 */
function resolveStreamKeepaliveMs(session) {
    if (session?.options?.keepaliveMs !== undefined) {
        const explicit = Number(session.options.keepaliveMs);
        if (!Number.isFinite(explicit) || explicit <= 0) return 0;
        return Math.max(STREAM_MIN_KEEPALIVE_MS, Math.min(65535, Math.round(explicit)));
    }
    if (((session?.statusInfo?.features || 0) & FW_FEAT_BIN_SELF_RECOVERY) !== 0) {
        return DEFAULT_STREAM_KEEPALIVE_MS;
    }
    return 0;
}

/**
 * Orders stream variable slots for fault isolation so firmware's reported lastErrVarIdx is probed first.
 * @param {number} varCount
 * @param {number | null | undefined} lastErrVarIdx
 */
function resolveSwdFaultSlotOrder(varCount, lastErrVarIdx) {
    const order = [];
    const hint = Number.isInteger(lastErrVarIdx) && lastErrVarIdx >= 0 && lastErrVarIdx < varCount ? lastErrVarIdx : -1;
    if (hint >= 0) order.push(hint);
    for (let i = 0; i < varCount; i++) {
        if (i !== hint) order.push(i);
    }
    return order;
}

/**
 * Builds sidebar/speed-control telemetry chips for a NearDapSamplingSession.
 * @param {any} session
 */
function buildNearDapTelemetryMetrics(session) {
    const metrics = [];
    const st = session.statusInfo;
    if (st) {
        const linkVal = session.wifi
            ? `Wi-Fi ${session.wifiHost}:${session.wifiPort}`
            : session.wireless
              ? `SLE ${st.txPhy} MCS${st.mcs} ${st.connIntervalMs.toFixed(2)}ms`
              : `Wired ${Math.round(st.baudrate / 1000)}k`;
        metrics.push({ id: "link", label: "Link", value: linkVal, inline: true });
    }
    const compiled = session._stream?.plan || session._compiled;
    if (compiled?.streamVars?.length) {
        const overflow = session._staticOverflowCount(compiled);
        metrics.push({
            id: "slots",
            label: "Slots",
            value:
                overflow > 0
                    ? `${compiled.streamVars.length}/${session._maxStreamVars} (+${overflow} host)`
                    : `${compiled.streamVars.length}/${session._maxStreamVars}`,
            severity: overflow > 0 ? "warning" : "info"
        });
    }
    if (session._stream?.startRsp) {
        metrics.push({
            id: "timer",
            label: "Timer",
            value: `${Math.round(session._stream.startRsp.actualRateHz)} Hz`
        });
    }
    if (session._lastTargetStats) {
        metrics.push({
            id: "swd",
            label: "Target SWD",
            value: `${session._lastTargetStats.swdReadUsAvg} us`
        });
    }
    const crc = session.transport?.streamCrcErrors || 0;
    const hasDrop = session._seqGaps > 0 || crc > 0 || session._swdErrors > 0 || session._ringDrops > 0;
    const ringPart = session._ringDrops > 0 ? ` drop:${session._ringDrops}` : "";
    metrics.push({
        id: "stream",
        label: "Stream",
        value: `rx:${session.transport?.streamRxFrames || 0} gap:${session._seqGaps} crc:${crc} ovr:${session._overruns} swd:${session._swdErrors}${ringPart}`,
        severity: hasDrop ? "warning" : "info"
    });
    return metrics;
}

/**
 * Wraps NearDapSwd behind the Cortex-M core memory adapter expected by xrdapCore helpers.
 * @param {any} session
 * @param {number} epoch
 * @param {number} timeoutMs
 */
function createSwdCoreMemory(session, epoch, timeoutMs) {
    const deadline = session._nowMs() + timeoutMs;
    const check = () => session._assertReadCurrent(epoch, deadline);
    const mapReadErr = (error) => {
        if (error?.code === "NEARDAP_SWD_FAULT") {
            return Object.assign(new Error(error.message), { code: "XRDAP_ITEM", cause: error });
        }
        if (error?.code === "NEARDAP_WRITE_FAILED") {
            return Object.assign(new Error(error.message), { code: "XRDAP_WRITE_FAILED", cause: error });
        }
        if (error?.code === "NEARDAP_IO" || error?.code === "NEARDAP_TIMEOUT" || error?.code === "NEARDAP_STATUS") {
            return Object.assign(new Error(error.message), {
                code: error.code.replace("NEARDAP_", "XRDAP_"),
                cause: error
            });
        }
        return error;
    };
    const write = async (address, bytes) => {
        check();
        try {
            await session.swd.writeMemory(address, bytes, session.memoryAp);
        } catch (error) {
            throw mapReadErr(error);
        }
        check();
    };
    return {
        epoch,
        clock: session.clock,
        forCleanup: () => createSwdCoreMemory(session, epoch, 800),
        check,
        read: async (address, size) => {
            check();
            try {
                const bytes = await session.swd.readMemory(address, size, session.memoryAp);
                check();
                return bytes;
            } catch (error) {
                throw mapReadErr(error);
            }
        },
        write,
        writeWord: async (address, value) => {
            const bytes = Buffer.alloc(4);
            bytes.writeUInt32LE(value >>> 0, 0);
            await write(address, bytes);
        }
    };
}

/**
 * Returns true when two compiled plans share the exact same hardware stream parameters so an active
 * onboard stream can be kept running while host-polled items or delivery metadata are hot-updated.
 * @param {any} left
 * @param {any} right
 */
function sameHardwareStreamConfig(left, right) {
    if (!left || !right) return false;
    const a = left.streamVars;
    const b = right.streamVars;
    if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return false;
    if (
        left.sampleRateHz !== right.sampleRateHz ||
        left.useDeltaTs !== right.useDeltaTs ||
        left.maxBatchBytes !== right.maxBatchBytes ||
        left.maxFlushMs !== right.maxFlushMs
    ) {
        return false;
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i].addr !== b[i].addr || a[i].size !== b[i].size || Boolean(a[i].isDpReg) !== Boolean(b[i].isDpReg)) {
            return false;
        }
    }
    return true;
}

/**
 * Stable signature for host-polled watch items (including runtime expansion paths) to detect whether
 * a plan change added or expanded a host-polled variable and warrants an immediate refresh.
 * @param {any} plan
 */
function hostPollPlanSignature(plan) {
    const items = Array.isArray(plan?.hostItems) ? plan.hostItems : [];
    if (!items.length) return "";
    return JSON.stringify(
        items.map((item) => [
            item.name,
            item.address >>> 0,
            item.size || 0,
            Array.isArray(item.runtimeExpanded) ? item.runtimeExpanded : null,
            item.runtimeSegments || null
        ])
    );
}

function canReuseRuntimePlan(cached, item) {
    if (!cached || !Array.isArray(cached.reads) || !cached.reads.length) return false;
    if (cached.address !== item.address >>> 0) return false;
    if (cached.expanded === null) return !Array.isArray(item.runtimeExpanded);
    if (!Array.isArray(item.runtimeExpanded)) return false;
    const current = new Set(item.runtimeExpanded);
    for (const path of cached.expanded) {
        if (!current.has(path)) return false;
    }
    return true;
}

function storeRuntimePlan(runtimePlans, item, reads) {
    if (!runtimePlans || !Array.isArray(reads) || !reads.length) return;
    if (runtimePlans.has(item.name)) runtimePlans.delete(item.name);
    else if (runtimePlans.size >= MAX_CACHED_RUNTIME_PLANS) {
        const oldest = runtimePlans.keys().next().value;
        if (oldest !== undefined) runtimePlans.delete(oldest);
    }
    runtimePlans.set(item.name, {
        address: item.address >>> 0,
        expanded: Array.isArray(item.runtimeExpanded) ? [...item.runtimeExpanded] : null,
        reads
    });
}

/**
 * Samples a C++/pointer runtime object over NearDapSwd using batched range reads (`readRanges`) and
 * warm prefetching across cycles/expansions, falling back cleanly on stale prefetch or per-range faults.
 * @param {{
 *   swd: any,
 *   memoryAp: number,
 *   clock: any,
 *   runtimePlans: Map<string, any> | null,
 *   item: any,
 *   guard: () => void,
 *   budget: { bytes: number, commands: number, deadline: number, maxBytes?: number, maxReads?: number }
 * }} params
 */
async function sampleNearDapRuntimeObject({ swd, memoryAp, clock, runtimePlans, item, guard, budget }) {
    const canBatch = typeof swd?.readRanges === "function";
    const read = async (address, size) => {
        guard();
        try {
            return await swd.readMemory(address, size, memoryAp);
        } catch (error) {
            if (error?.code === "NEARDAP_SWD_FAULT") return null;
            throw error;
        }
    };
    const readMany = canBatch
        ? async (ranges) => {
              if (!Array.isArray(ranges) || !ranges.length) return null;
              guard();
              try {
                  const blocks = await swd.readRanges(ranges, memoryAp);
                  guard();
                  return blocks;
              } catch (error) {
                  if (error?.code === "NEARDAP_SWD_FAULT") return null;
                  throw error;
              }
          }
        : null;

    const cached = canBatch && runtimePlans ? runtimePlans.get(item.name) : null;
    const plan = canReuseRuntimePlan(cached, item) ? cached.reads : null;
    if (cached && !plan) runtimePlans.delete(item.name);
    const before = { bytes: budget.bytes, commands: budget.commands };
    let prefetched = null;

    if (plan && readMany) {
        const bytes = plan.reduce((sum, entry) => sum + entry.size * (entry.descriptor ? 2 : 1), 0);
        const commands = plan.reduce((sum, entry) => sum + (entry.descriptor ? 2 : 1), 0);
        if (
            budget.bytes + bytes <= (budget.maxBytes || RUNTIME_CYCLE_BYTES) &&
            budget.commands + commands <= (budget.maxReads || RUNTIME_CYCLE_READS)
        ) {
            try {
                const blocks = await readMany(plan);
                if (blocks) {
                    prefetched = plan.map((entry, index) => ({ address: entry.address, bytes: blocks[index] }));
                }
            } catch (error) {
                runtimePlans?.delete(item.name);
                throw error;
            }
        }
    }

    const reader = new RuntimeObjectReader(item, read, guard, budget, {
        clock,
        prefetched,
        readMany
    });
    try {
        const runtimeTree = await reader.sample();
        if (canBatch) storeRuntimePlan(runtimePlans, item, reader.reads);
        return { name: item.name, runtimeTree };
    } catch (error) {
        if (!prefetched || error?.code !== "LIVE_READ_BUDGET_EXCEEDED" || !reader.prefetchStale()) throw error;
        guard();
        runtimePlans?.delete(item.name);
        Object.assign(budget, before);
        return sampleNearDapRuntimeObject({ swd, memoryAp, clock, runtimePlans: null, item, guard, budget });
    }
}

function bytesToLittleUint(bytes, size) {
    if (size === 1) return bytes[0] & 0xff;
    if (size === 2) return (bytes[0] | (bytes[1] << 8)) & 0xffff;
    return (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0;
}

function littleUintToBytes(value, size) {
    const v = value >>> 0;
    if (size === 1) return [v & 0xff];
    if (size === 2) return [v & 0xff, (v >>> 8) & 0xff];
    return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

function canUseInlinePeripheralBatch(session) {
    return (
        Boolean(session?._stream) &&
        session._inlineMemBatchSupported !== false &&
        typeof session.transport?.streamMemBatch === "function" &&
        ((session.statusInfo?.features || 0) & FW_FEAT_STREAM_MEM_BATCH) !== 0
    );
}

function canUseInlinePeripheralSingle(session, reads, writes) {
    if (
        !session?._stream ||
        session._inlineMemOpSupported === false ||
        typeof session.transport?.streamMemRead !== "function" ||
        typeof session.transport?.streamMemWrite !== "function" ||
        ((session.statusInfo?.features || 0) & FW_FEAT_STREAM_MEM_OP) === 0
    ) {
        return false;
    }
    return writes.length > 0 || reads.length <= INLINE_SINGLE_PERIPHERAL_READ_MAX;
}

function attachPeripheralErrorDetails(error, output, attempted, acknowledged) {
    error.retryable = false;
    error.details = {
        ...error.details,
        completed: output.writes,
        attempted,
        writeAcknowledged: acknowledged,
        resultUnknown: attempted !== null && !acknowledged
    };
    return error;
}

async function tryInlinePeripheralBatch(session, reads, writes, check, deadline) {
    const output = { reads: [], writes: [] };
    let attempted = null;
    let acknowledged = false;
    const remainingMs = () => Math.max(250, Math.min(2000, deadline - session._nowMs()));

    try {
        check();
        if (reads.length) {
            const ops = reads.map((item) => ({
                op: STREAM_MEM_OP_READ,
                size: item.size,
                addr: item.address >>> 0,
                value: 0
            }));
            const res = await session.transport.streamMemBatch(ops, {
                apIndex: session.memoryAp,
                timeoutMs: remainingMs()
            });
            if (res.status === STREAM_STATUS_PARAM_ERR || res.status === STREAM_STATUS_UNAVAILABLE) {
                session._inlineMemBatchSupported = false;
                return null;
            }
            if (res.status === STREAM_STATUS_BUSY) return null;
            if (res.status === STREAM_STATUS_SWD_FAIL) {
                const failed = reads[res.completedCount] || reads[0];
                throw nearDapError(
                    "NEARDAP_SWD_FAULT",
                    `Near-DAP inline batch read failed at 0x${(failed.address >>> 0).toString(16)} (ack=${res.lastAck})`,
                    { streamStatus: res.status, ack: res.lastAck, completedCount: res.completedCount }
                );
            }
            if (res.status !== STREAM_STATUS_OK || res.completedCount !== reads.length) {
                throw nearDapError(
                    res.status === STREAM_STATUS_OK ? "NEARDAP_PROTOCOL" : "NEARDAP_STATUS",
                    `Near-DAP inline batch read failed (status=${res.status}, completed=${res.completedCount}/${reads.length})`,
                    { streamStatus: res.status, ack: res.lastAck }
                );
            }
            check();
            for (let i = 0; i < reads.length; i++) {
                output.reads.push(littleUintToBytes(res.values[i], reads[i].size));
            }
        }

        for (const item of writes) {
            check();
            const ops = [
                {
                    op: STREAM_MEM_OP_EXPECT,
                    size: item.size,
                    addr: item.address >>> 0,
                    value: bytesToLittleUint(item.expected, item.size)
                },
                {
                    op: STREAM_MEM_OP_WRITE,
                    size: item.size,
                    addr: item.address >>> 0,
                    value: bytesToLittleUint(item.bytes, item.size)
                },
                {
                    op: STREAM_MEM_OP_READ,
                    size: item.size,
                    addr: item.address >>> 0,
                    value: 0
                }
            ];
            attempted = item.address;
            acknowledged = false;
            const res = await session.transport.streamMemBatch(ops, {
                apIndex: session.memoryAp,
                timeoutMs: remainingMs()
            });
            if (
                (res.status === STREAM_STATUS_PARAM_ERR || res.status === STREAM_STATUS_UNAVAILABLE) &&
                res.completedCount === 0 &&
                output.writes.length === 0
            ) {
                session._inlineMemBatchSupported = false;
                return null;
            }
            if (res.status === STREAM_STATUS_BUSY && res.completedCount === 0 && output.writes.length === 0) {
                return null;
            }
            if (res.status === STREAM_STATUS_VALUE_MISMATCH) {
                attempted = null;
                acknowledged = false;
                throw Object.assign(new Error("Peripheral register changed before writing"), {
                    code: "PERIPHERAL_VALUE_CHANGED"
                });
            }
            if (res.status === STREAM_STATUS_SWD_FAIL) {
                if (res.completedCount === 0) {
                    attempted = null;
                    acknowledged = false;
                    throw nearDapError(
                        "NEARDAP_SWD_FAULT",
                        `Near-DAP inline peripheral pre-read fault at 0x${(item.address >>> 0).toString(16)} (ack=${res.lastAck})`,
                        { streamStatus: res.status, ack: res.lastAck }
                    );
                }
                if (res.completedCount === 1) {
                    throw nearDapError(
                        "NEARDAP_WRITE_FAILED",
                        `Near-DAP inline peripheral write fault at 0x${(item.address >>> 0).toString(16)} (ack=${res.lastAck})`,
                        { streamStatus: res.status, ack: res.lastAck }
                    );
                }
                // completedCount === 2: EXPECT and WRITE succeeded; only trailing READBACK faulted.
                acknowledged = true;
                output.writes.push({
                    bytesWritten: item.size,
                    readBackError: `SWD readback fault (ack=${res.lastAck})`
                });
                session._inlineWrites++;
                check();
                attempted = null;
                acknowledged = false;
                continue;
            }
            if (res.status !== STREAM_STATUS_OK || res.completedCount !== 3) {
                throw nearDapError(
                    res.status === STREAM_STATUS_OK ? "NEARDAP_PROTOCOL" : "NEARDAP_STATUS",
                    `Near-DAP inline peripheral write failed (status=${res.status}, completed=${res.completedCount}/3)`,
                    { streamStatus: res.status, ack: res.lastAck }
                );
            }
            acknowledged = true;
            output.writes.push({
                bytesWritten: item.size,
                readBack: littleUintToBytes(res.values[2], item.size)
            });
            session._inlineWrites++;
            check();
            attempted = null;
            acknowledged = false;
        }
        return output;
    } catch (error) {
        throw attachPeripheralErrorDetails(error, output, attempted, acknowledged);
    }
}

async function tryInlinePeripheralSingle(session, reads, writes, check) {
    const inlineMem = createInlineStreamMemory(session.transport, session.memoryAp);
    const output = { reads: [], writes: [] };
    let attempted = null;
    let acknowledged = false;
    try {
        check();
        for (const item of reads) {
            check();
            const bytes = await inlineMem.readMemory(item.address, item.size);
            output.reads.push(Array.from(bytes));
        }
        for (const item of writes) {
            check();
            const before = Array.from(await inlineMem.readMemory(item.address, item.size));
            if (before.some((b, idx) => b !== item.expected[idx])) {
                throw Object.assign(new Error("Peripheral register changed before writing"), {
                    code: "PERIPHERAL_VALUE_CHANGED"
                });
            }
            check();
            attempted = item.address;
            acknowledged = false;
            await inlineMem.writeMemory(item.address, Buffer.from(item.bytes));
            acknowledged = true;
            const write = { bytesWritten: item.size };
            output.writes.push(write);
            session._inlineWrites++;
            check();
            try {
                write.readBack = Array.from(await inlineMem.readMemory(item.address, item.size));
            } catch (error) {
                check();
                write.readBackError = error.message;
            }
            attempted = null;
            acknowledged = false;
        }
        return output;
    } catch (error) {
        const beforeAnyWrite = output.writes.length === 0 && attempted === null;
        if (beforeAnyWrite) {
            if (
                error?.streamStatus === STREAM_STATUS_PARAM_ERR ||
                error?.streamStatus === STREAM_STATUS_UNAVAILABLE ||
                error?.code === "NEARDAP_PROTOCOL"
            ) {
                session._inlineMemOpSupported = false;
                return null;
            }
            if (error?.streamStatus === STREAM_STATUS_BUSY) {
                return null;
            }
        }
        throw attachPeripheralErrorDetails(error, output, attempted, acknowledged);
    }
}

/**
 * Executes a peripheral read/write transaction on a NearDapSamplingSession using:
 * 1) Inline STREAM_SUBCMD_MEM_OP_BATCH (0x05) when streaming on batch-capable firmware.
 * 2) Inline STREAM_SUBCMD_MEM_OP (0x04) for writes or small read sets on v0.2/v0.3 firmware.
 * 3) Paused SWD bus with batched NearDapSwd.readItems() fallback.
 * @param {any} session
 * @param {{ reads: Array<any>, writes: Array<any>, epoch: number, deadline: number }} params
 */
async function executePeripheralTransaction(session, { reads, writes, epoch, deadline }) {
    const check = () => session._assertReadCurrent(epoch, deadline);
    if (canUseInlinePeripheralBatch(session)) {
        const result = await tryInlinePeripheralBatch(session, reads, writes, check, deadline);
        if (result) return result;
    }
    if (canUseInlinePeripheralSingle(session, reads, writes)) {
        const result = await tryInlinePeripheralSingle(session, reads, writes, check);
        if (result) return result;
    }
    return session._withSwdBus(async () => {
        const output = { reads: [], writes: [] };
        let attempted = null;
        let acknowledged = false;
        try {
            check();
            if (reads.length) {
                const buffers =
                    typeof session.swd.readItems === "function"
                        ? await session.swd.readItems(reads, session.memoryAp)
                        : await Promise.all(
                              reads.map((item) => session.swd.readMemory(item.address, item.size, session.memoryAp))
                          );
                check();
                for (const bytes of buffers) output.reads.push(Array.from(bytes));
            }
            for (const item of writes) {
                check();
                const before = Array.from(await session.swd.readMemory(item.address, item.size, session.memoryAp));
                if (before.some((b, idx) => b !== item.expected[idx])) {
                    throw Object.assign(new Error("Peripheral register changed before writing"), {
                        code: "PERIPHERAL_VALUE_CHANGED"
                    });
                }
                check();
                attempted = item.address;
                acknowledged = false;
                await session.swd.writeMemory(item.address, Buffer.from(item.bytes), session.memoryAp);
                acknowledged = true;
                const write = { bytesWritten: item.size };
                output.writes.push(write);
                check();
                try {
                    write.readBack = Array.from(
                        await session.swd.readMemory(item.address, item.size, session.memoryAp)
                    );
                } catch (error) {
                    check();
                    write.readBackError = error.message;
                }
                attempted = null;
                acknowledged = false;
            }
            return output;
        } catch (error) {
            throw attachPeripheralErrorDetails(error, output, attempted, acknowledged);
        }
    });
}

function canUseInlineHybridPoll(session) {
    return (
        Boolean(session?._stream) &&
        Boolean(session.transport?.streamActive) &&
        session._inlineMemBatchSupported !== false &&
        typeof session.transport?.streamMemBatch === "function" &&
        ((session.statusInfo?.features || 0) & FW_FEAT_STREAM_MEM_BATCH) !== 0
    );
}

function splitRangeToInlineReadOps(address, size) {
    if (
        !Number.isSafeInteger(address) ||
        !Number.isSafeInteger(size) ||
        size < 1 ||
        address < 0 ||
        address + size > 0x100000000
    ) {
        throw nearDapError("NEARDAP_INVALID_ARG", "Invalid Near-DAP inline read range");
    }
    const ops = [];
    let cur = address >>> 0;
    let rem = size;
    while (rem > 0) {
        let unit = 1;
        if (rem >= 4 && cur % 4 === 0) unit = 4;
        else if (rem >= 2 && cur % 2 === 0) unit = 2;
        ops.push({ op: STREAM_MEM_OP_READ, size: unit, addr: cur, value: 0 });
        cur = (cur + unit) >>> 0;
        rem -= unit;
    }
    return ops;
}

function createInlineHybridSwdAdapter(session, { guard, deadline }) {
    const remainingMs = () => Math.max(250, Math.min(1500, deadline - session._nowMs()));
    const readRanges = async (ranges) => {
        if (!Array.isArray(ranges) || !ranges.length) return [];
        const allOps = [];
        const spans = [];
        for (const range of ranges) {
            const ops = splitRangeToInlineReadOps(range.address, range.size);
            spans.push({ start: allOps.length, count: ops.length, size: range.size });
            for (const op of ops) allOps.push(op);
        }
        const values = new Array(allOps.length);
        for (let offset = 0; offset < allOps.length; offset += STREAM_MEM_BATCH_MAX_OPS) {
            guard();
            const chunk = allOps.slice(offset, offset + STREAM_MEM_BATCH_MAX_OPS);
            const res = await session.transport.streamMemBatch(chunk, {
                apIndex: session.memoryAp,
                timeoutMs: remainingMs()
            });
            if (res.status === STREAM_STATUS_PARAM_ERR || res.status === STREAM_STATUS_UNAVAILABLE) {
                session._inlineMemBatchSupported = false;
                throw nearDapError(INLINE_HYBRID_FALLBACK_CODE, "Inline stream batch reads unsupported");
            }
            if (res.status === STREAM_STATUS_BUSY) {
                throw nearDapError(INLINE_HYBRID_FALLBACK_CODE, "Inline stream batch read busy");
            }
            if (res.status === STREAM_STATUS_SWD_FAIL) {
                const failed = chunk[res.completedCount] || chunk[0];
                throw nearDapError(
                    "NEARDAP_SWD_FAULT",
                    `Near-DAP inline hybrid read fault at 0x${(failed.addr >>> 0).toString(16)} (ack=${res.lastAck})`,
                    { streamStatus: res.status, ack: res.lastAck }
                );
            }
            if (res.status !== STREAM_STATUS_OK || res.completedCount !== chunk.length) {
                throw nearDapError(
                    res.status === STREAM_STATUS_OK ? "NEARDAP_PROTOCOL" : "NEARDAP_STATUS",
                    `Near-DAP inline hybrid read failed (status=${res.status}, completed=${res.completedCount}/${chunk.length})`,
                    { streamStatus: res.status, ack: res.lastAck }
                );
            }
            for (let i = 0; i < chunk.length; i++) values[offset + i] = res.values[i];
            guard();
        }
        return spans.map(({ start, count, size }) => {
            const out = Buffer.alloc(size);
            let byteOff = 0;
            for (let i = 0; i < count; i++) {
                const op = allOps[start + i];
                const val = values[start + i] >>> 0;
                if (op.size === 4) out.writeUInt32LE(val, byteOff);
                else if (op.size === 2) out.writeUInt16LE(val & 0xffff, byteOff);
                else out[byteOff] = val & 0xff;
                byteOff += op.size;
            }
            return out;
        });
    };
    return {
        readRanges,
        async readMemory(address, size) {
            const [buf] = await readRanges([{ address, size }]);
            return buf;
        }
    };
}

/**
 * Executes a hybrid host-poll cycle inline over STREAM_SUBCMD_MEM_OP_BATCH (0x05) without
 * stopping/restarting the active hardware stream. Returns true when handled inline, or false
 * when firmware rejects inline batching (caller should fall back to _withSwdBus).
 * @param {any} session
 * @param {{
 *   due: Array<{ watch: any, graph: boolean, sidebar: boolean }>,
 *   plan: any,
 *   delivery: any,
 *   current: () => boolean,
 *   cycleBudgetMs: number,
 *   hostPollBytes: number,
 *   minInterval: number
 * }} params
 */
async function executeInlineHybridPoll(
    session,
    { due, plan, delivery, current, cycleBudgetMs, hostPollBytes, minInterval }
) {
    if (!canUseInlineHybridPoll(session)) return false;
    const savedSchedule = due.map(({ watch }) => ({ watch, graphAt: watch.graphAt, sidebarAt: watch.sidebarAt }));
    const samples = [];
    const epoch = session.targetEpoch;
    const readStart = session._nowMs();
    const effectiveBudgetMs = Math.max(cycleBudgetMs, INLINE_HYBRID_POLL_MIN_BUDGET_MS);
    const deadline = readStart + effectiveBudgetMs;
    const guard = () => {
        if (!current()) throw Object.assign(new Error("Sampling plan changed"), { code: "LIVE_READ_CANCELLED" });
        session._assertReadCurrent(epoch, deadline);
    };
    const inlineSwd = createInlineHybridSwdAdapter(session, { guard, deadline });
    const budget = session._runtimeReadBudget(effectiveBudgetMs);

    try {
        for (const { watch, graph, sidebar } of due) {
            if (session._pendingWrites > 0 && samples.length > 0) break;
            if (graph) watch.graphAt = readStart + Math.max(minInterval, plan.graphPeriodMs);
            if (sidebar) watch.sidebarAt = readStart + minInterval;
            const item = watch.item;
            try {
                guard();
                if (!item.runtimeLayout && item.size > hostPollBytes) {
                    throw Object.assign(new Error("Variable exceeds Near-DAP host poll byte budget"), {
                        code: "LIVE_READ_BUDGET_EXCEEDED"
                    });
                }
                let sample;
                if (item.runtimeLayout) {
                    sample = await sampleNearDapRuntimeObject({
                        swd: inlineSwd,
                        memoryAp: session.memoryAp,
                        clock: session.clock,
                        runtimePlans: session._runtimePlans,
                        item,
                        guard,
                        budget
                    });
                } else {
                    try {
                        const bytes = await inlineSwd.readMemory(item.address, item.size);
                        guard();
                        sample = { name: item.name, bytes };
                    } catch (error) {
                        if (error?.code === "NEARDAP_SWD_FAULT") sample = { name: item.name, bytes: null };
                        else throw error;
                    }
                }
                samples.push({ ...sample, graph, sidebar });
            } catch (error) {
                if (error?.code === INLINE_HYBRID_FALLBACK_CODE) throw error;
                if (!current() || epoch !== session.targetEpoch) return true;
                if (!error.code?.startsWith("LIVE_")) throw error;
                samples.push({
                    name: item.name,
                    bytes: null,
                    graph,
                    sidebar,
                    diagnostic: { code: error.code, message: error.message }
                });
            }
        }
    } catch (error) {
        if (error?.code === INLINE_HYBRID_FALLBACK_CODE) {
            for (const entry of savedSchedule) {
                entry.watch.graphAt = entry.graphAt;
                entry.watch.sidebarAt = entry.sidebarAt;
            }
            return false;
        }
        throw error;
    }

    if (!samples.length || !current() || epoch !== session.targetEpoch) return true;
    const t = session._nextSampleTimeMs();
    session._deliverFrames([{ t, samples }], plan, delivery);
    return true;
}

module.exports = {
    DEFAULT_STREAM_KEEPALIVE_MS,
    validateWriteItems,
    isInlineMemSizeSupported,
    canUseInlineStreamWrite,
    createInlineStreamMemory,
    isInlineUnsupportedError,
    executeWriteTransaction,
    executePeripheralTransaction,
    canUseInlineHybridPoll,
    splitRangeToInlineReadOps,
    executeInlineHybridPoll,
    resolveStreamKeepaliveMs,
    resolveSwdFaultSlotOrder,
    buildNearDapTelemetryMetrics,
    createSwdCoreMemory,
    sameHardwareStreamConfig,
    hostPollPlanSignature,
    sampleNearDapRuntimeObject
};
