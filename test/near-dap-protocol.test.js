"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const {
    BIN_CMD_DAP_SLE,
    BIN_CMD_PING,
    BIN_CMD_SET_MODE,
    BIN_CMD_STREAM_DATA,
    BIN_HEADER_SIZE,
    BIN_HOST_STATS_PAYLOAD_SIZE,
    BIN_MODE_IDLE,
    BIN_MODE_SLE,
    BIN_MODE_UNPAIR,
    BIN_MODE_WIFI,
    BIN_MODE_WIRED,
    BIN_PROTO_VERSION,
    BIN_SCAN_ENTRY_SIZE,
    BIN_SESSION_PROFILE_DEBUG_RTT,
    BIN_SESSION_PROFILE_DEFAULT,
    BIN_SESSION_PROFILE_FLASH,
    BIN_SESSION_PROFILE_STREAM,
    BIN_STATUS_OK,
    BIN_STATUS_PAYLOAD_SIZE,
    BIN_STREAM_MAX_PAYLOAD,
    BOARD_MODES,
    FW_FEAT_HIGH_RATE_STOP_SAFE,
    FW_FEAT_SESSION_PROFILE,
    FW_FEAT_STREAM_AUTO_RATE,
    FW_FEAT_STREAM_MEM_BATCH,
    FW_FEAT_STREAM_MEM_OP,
    FW_FEAT_SYMMETRIC_SLE,
    FW_FEAT_WIFI_STATUS_FRAME,
    FW_FEAT_WIRED_SESSION_PAUSE,
    STREAM_BATCH_FLAG_DELTA_TS,
    STREAM_BATCH_FLAG_FAULT_ISOLATED,
    STREAM_BATCH_FLAG_FAULT_MASK,
    STREAM_BATCH_FLAG_FINAL,
    STREAM_BATCH_FLAG_OVERRUN,
    STREAM_BATCH_FLAG_RING_DROP,
    STREAM_BATCH_FLAG_SWD_ERR,
    STREAM_BATCH_HDR_SIZE,
    STREAM_FLAG_AUTO_ATTACH,
    STREAM_FLAG_AUTO_MAX_RATE,
    STREAM_FLAG_DELTA_TS,
    STREAM_FLAG_ISOLATE_FAULT,
    STREAM_FLAG_SKIP_SWD_ERR,
    STREAM_MAX_RATE_HZ,
    STREAM_MAX_VARS,
    STREAM_MEM_BATCH_MAX_OPS,
    STREAM_MEM_OP_EXPECT,
    STREAM_MEM_OP_READ,
    STREAM_MEM_OP_RSP_SIZE,
    STREAM_MEM_OP_WRITE,
    STREAM_PROTO_VERSION,
    STREAM_START_RSP_SIZE,
    STREAM_STATS_RSP_SIZE,
    STREAM_STATUS_OK,
    STREAM_STATUS_PARAM_ERR,
    STREAM_STATUS_VALUE_MISMATCH,
    STREAM_SUBCMD_MEM_OP,
    STREAM_SUBCMD_MEM_OP_BATCH,
    STREAM_SUBCMD_START,
    TCP_STREAM_DATA_TYPE,
    DAP_PACKET_SIZE,
    BinFrameParser,
    TcpDapFrameParser,
    classifyRssiLevel,
    crc16Ccitt,
    dapCommandLength,
    encodeBinFrame,
    encodeMdnsPtrQuery,
    encodeStreamMemBatchReq,
    encodeStreamMemOpReq,
    encodeStreamStartReq,
    encodeTcpDapPacket,
    parseAtModeLine,
    parseAtStatLine,
    parseAtVerLine,
    parseAtWifiInfoLine,
    parseBinScanResponse,
    parseBinStatus,
    parseMdnsNearDapReply,
    parseStreamBatch,
    parseStreamHostStats,
    parseStreamMemBatchRsp,
    parseStreamMemOpRsp,
    parseStreamStartRsp,
    parseStreamTargetStats,
    parseWifiDiscoveryReply
} = require("../src/nearDapProtocol");
const { compileNearDapPlan, decodeStreamBatchToFrames } = require("../src/nearDapPlan");

function buildBatchPayload({
    flags = 0,
    sessionId = 1,
    frameSeq = 0,
    firstSampleIdx = 0,
    baseTsUs = 1000000n,
    varSizes = [4],
    records = []
}) {
    const delta = (flags & STREAM_BATCH_FLAG_DELTA_TS) !== 0;
    const recBytes = (delta ? 2 : 4) + varSizes.reduce((a, b) => a + b, 0);
    const buf = Buffer.alloc(STREAM_BATCH_HDR_SIZE + records.length * recBytes);
    buf[0] = STREAM_PROTO_VERSION;
    buf[1] = flags;
    buf.writeUInt16LE(sessionId, 2);
    buf.writeUInt32LE(frameSeq, 4);
    buf.writeUInt32LE(firstSampleIdx, 8);
    buf.writeBigUInt64LE(baseTsUs, 12);
    buf.writeUInt16LE(records.length, 20);
    buf[22] = recBytes;
    buf[23] = varSizes.length;
    let off = STREAM_BATCH_HDR_SIZE;
    for (const rec of records) {
        if (delta) {
            buf.writeUInt16LE(rec.ts & 0xffff, off);
            off += 2;
        } else {
            buf.writeUInt32LE(rec.ts >>> 0, off);
            off += 4;
        }
        for (let i = 0; i < varSizes.length; i++) {
            const sz = varSizes[i];
            const val = rec.values[i] >>> 0;
            if (sz === 4) buf.writeUInt32LE(val, off);
            else if (sz === 2) buf.writeUInt16LE(val & 0xffff, off);
            else buf[off] = val & 0xff;
            off += sz;
        }
    }
    return buf;
}

scenario("CRC-16/CCITT-FALSE, binary framing, stray log skipping, and CRC resync", () => {
    assert.strictEqual(crc16Ccitt(Buffer.from("123456789", "ascii")), 0x29b1);

    const frame1 = encodeBinFrame(BIN_CMD_PING, 7, Buffer.from([1, 2, 3]), BIN_STATUS_OK);
    const frame2 = encodeBinFrame(BIN_CMD_STREAM_DATA, 8, Buffer.alloc(1200, 0xab), 0, 1360);
    const bad = Buffer.from(encodeBinFrame(BIN_CMD_PING, 9, Buffer.from([9, 9])));
    bad[bad.length - 1] ^= 0xff; // corrupt CRC

    const crcFailures = [];
    const parser = new BinFrameParser({
        onCrcFail: (type, seq) => crcFailures.push({ type, seq })
    });
    parser.push(Buffer.from("[SDK] boot log line\r\n", "ascii"));
    parser.push(bad);
    parser.push(frame1.subarray(0, 5));
    assert.strictEqual(parser.popFrame(), null);
    assert.strictEqual(crcFailures.length, 1);
    assert.deepStrictEqual(crcFailures[0], { type: BIN_CMD_PING, seq: 9 });

    const incomplete = parser.peekIncompleteHeader();
    assert.strictEqual(incomplete, null);
    parser.push(frame1.subarray(5));
    parser.push(frame2);

    const f1 = parser.popFrame();
    assert.ok(f1);
    assert.strictEqual(f1.msgType, BIN_CMD_PING);
    assert.strictEqual(f1.seq, 7);
    assert.deepStrictEqual(f1.payload, Buffer.from([1, 2, 3]));

    const f2 = parser.popFrame();
    assert.ok(f2);
    assert.strictEqual(f2.msgType, BIN_CMD_STREAM_DATA);
    assert.strictEqual(f2.seq, 8);
    assert.strictEqual(f2.payload.length, 1200);
    assert.strictEqual(parser.popFrame(), null);

    // Partial frame header inspection on idle timeout
    const partial = encodeBinFrame(BIN_CMD_PING, 42, Buffer.alloc(20));
    parser.push(partial.subarray(0, BIN_HEADER_SIZE + 4));
    assert.deepStrictEqual(parser.peekIncompleteHeader(), {
        msgType: BIN_CMD_PING,
        flags: 0,
        seq: 42,
        payloadLen: 20
    });
    assert.throws(() => encodeBinFrame(BIN_CMD_PING, 1, Buffer.alloc(600), 0, 512), { code: "NEARDAP_PROTOCOL" });
});

scenario("Status, DAP command trimming, and stream control structs decode faithfully", () => {
    const statusBuf = Buffer.alloc(BIN_STATUS_PAYLOAD_SIZE);
    statusBuf[0] = BIN_PROTO_VERSION;
    statusBuf[1] = 0xc7; // sle_enabled | connected | host_ready | pipelined | stream_supported
    statusBuf.writeUInt16LE(1024, 2);
    statusBuf.writeUInt32LE(2000000, 4);
    statusBuf[8] = BIN_MODE_SLE;
    statusBuf[9] = 1; // INITIATOR
    statusBuf[10] = 5; // READY
    statusBuf[11] = 2; // 4M
    statusBuf[12] = 10; // MCS10
    statusBuf.writeUInt16LE(12, 13); // 1.50 ms
    statusBuf.writeUInt16LE(1500, 15);
    Buffer.from("E2BB006329A6", "hex").copy(statusBuf, 17);
    Buffer.from("E2826BF1714E", "hex").copy(statusBuf, 23);
    statusBuf[35] = 0;
    statusBuf[36] = 4;
    statusBuf[37] = 0;
    statusBuf[38] = 48;
    statusBuf[53] = 3;

    const status = parseBinStatus(statusBuf);
    assert.strictEqual(status.protoVer, 4);
    assert.strictEqual(status.boardMode, "SLE");
    assert.strictEqual(status.sleLinkSide, "INITIATOR");
    assert.strictEqual(status.linkReady, true);
    assert.strictEqual(status.streamSupported, true);
    assert.strictEqual(status.pipelined, true);
    assert.strictEqual(status.linkState, "READY");
    assert.strictEqual(status.txPhy, "4M");
    assert.strictEqual(status.mcs, 10);
    assert.strictEqual(status.connIntervalMs, 1.5);
    assert.strictEqual(status.localMac, "E2BB006329A6");
    assert.strictEqual(status.peerMac, "E2826BF1714E");
    assert.strictEqual(status.recommendedPipeline, 3);

    // Reject older firmware protocols (< v4) with NEARDAP_FIRMWARE_UPGRADE_REQUIRED
    const legacyV1 = Buffer.alloc(29);
    legacyV1[0] = 1;
    assert.throws(() => parseBinStatus(legacyV1), { code: "NEARDAP_FIRMWARE_UPGRADE_REQUIRED", protoVer: 1 });
    const legacyV3 = Buffer.alloc(54);
    legacyV3[0] = 3;
    assert.throws(() => parseBinStatus(legacyV3), { code: "NEARDAP_FIRMWARE_UPGRADE_REQUIRED", protoVer: 3 });
    const shortV4 = Buffer.alloc(57);
    shortV4[0] = 4;
    assert.throws(() => parseBinStatus(shortV4), { code: "NEARDAP_PROTOCOL" });

    assert.strictEqual(dapCommandLength(Buffer.from([0x00, 0x03, 0, 0])), 2);
    assert.strictEqual(dapCommandLength(Buffer.from([0x05, 0x00, 0x02, 0x05, 1, 2, 3, 4, 0x0f, 0, 0])), 9);
    assert.strictEqual(dapCommandLength(Buffer.from([0x06, 0x00, 0x04, 0x00, 0x0f, 0, 0])), 5);
    assert.strictEqual(dapCommandLength(Buffer.from([0x06, 0x00, 0x02, 0x00, 0x0d, 1, 2, 3, 4, 5, 6, 7, 8, 9])), 13);
    assert.strictEqual(dapCommandLength(Buffer.from([0x12, 16, 0x9e, 0xe7, 0xff])), 4);

    const req = encodeStreamStartReq(
        [
            { addr: 0xe0001004, size: 4 },
            { addr: 0x20000010, size: 2 },
            { addr: 0x20000012, size: 1, isDpReg: true }
        ],
        10000,
        { swdClockHz: 8000000, flags: STREAM_FLAG_AUTO_ATTACH | STREAM_FLAG_DELTA_TS }
    );
    assert.strictEqual(req.length, 24 + 3 * 8);
    assert.strictEqual(req[0], STREAM_SUBCMD_START);
    assert.strictEqual(req[3], 3);
    assert.strictEqual(req.readUInt32LE(4), 10000);
    assert.strictEqual(req.readUInt32LE(24), 0xe0001004);
    assert.strictEqual(req[24 + 16 + 5], 1);

    const rspBuf = Buffer.alloc(STREAM_START_RSP_SIZE);
    rspBuf[0] = STREAM_SUBCMD_START;
    rspBuf[1] = 0;
    rspBuf[2] = 9;
    rspBuf.writeUInt16LE(130, 4);
    rspBuf.writeUInt16LE(1194, 6);
    rspBuf.writeUInt16LE(42, 8);
    rspBuf.writeUInt32LE(0x6ba02477, 12);
    rspBuf.writeUInt32LE(40000000, 16);
    rspBuf.writeUInt32LE(4000, 20);
    rspBuf.writeUInt32LE(10000000, 24);
    rspBuf.writeUInt32LE(0x23000002, 28);
    const startRsp = parseStreamStartRsp(rspBuf);
    assert.strictEqual(startRsp.sessionId, 42);
    assert.strictEqual(startRsp.dpidr, 0x6ba02477);
    assert.strictEqual(startRsp.actualRateHz, 10000);

    const statsBuf = Buffer.alloc(STREAM_STATS_RSP_SIZE);
    statsBuf[2] = 1;
    statsBuf.writeUInt32LE(50000, 8);
    statsBuf.writeUInt32LE(18, 40);
    statsBuf.writeBigUInt64LE(1000n, 48);
    statsBuf.writeBigUInt64LE(5001000n, 56);
    const tgtStats = parseStreamTargetStats(statsBuf);
    assert.strictEqual(tgtStats.running, true);
    assert.strictEqual(tgtStats.samplesCaptured, 50000);
    assert.strictEqual(tgtStats.swdReadUsAvg, 18);

    const hostBuf = Buffer.alloc(BIN_HOST_STATS_PAYLOAD_SIZE);
    hostBuf.writeUInt32LE(200, 4);
    hostBuf.writeUInt32LE(240000, 8);
    hostBuf.writeBigUInt64LE(1000000n, 32);
    hostBuf.writeBigUInt64LE(2000000n, 40);
    const hostStats = parseStreamHostStats(hostBuf);
    assert.strictEqual(hostStats.sleRxFrames, 200);
    assert.ok(hostStats.sleRxKibPerSec > 230);
});

scenario("Stream batch decoder handles u32 wraparound, delta16 timestamps, and mixed variable widths", () => {
    // 32-bit wraparound across 0xFFFFFFFF -> 0x00000020
    const baseWrap = 0x00000001ffffffe0n;
    const rawU32 = buildBatchPayload({
        flags: STREAM_BATCH_FLAG_FINAL,
        sessionId: 5,
        frameSeq: 10,
        firstSampleIdx: 100,
        baseTsUs: baseWrap,
        varSizes: [4, 2, 1],
        records: [
            { ts: 0xffffffe0, values: [0x11223344, 0x5566, 0x77] },
            { ts: 0x00000020, values: [0x8899aabb, 0xccdd, 0xee] }
        ]
    });
    const decodedU32 = parseStreamBatch(rawU32, [4, 2, 1]);
    assert.strictEqual(decodedU32.isFinal, true);
    assert.strictEqual(decodedU32.samples.length, 2);
    assert.strictEqual(decodedU32.samples[0].tsUs, 0x00000001ffffffe0n);
    assert.strictEqual(decodedU32.samples[1].tsUs, 0x0000000200000020n);
    assert.strictEqual(decodedU32.samples[1].rawValues[0].readUInt32LE(0), 0x8899aabb);
    assert.strictEqual(decodedU32.samples[1].rawValues[1].readUInt16LE(0), 0xccdd);
    assert.strictEqual(decodedU32.samples[1].rawValues[2][0], 0xee);

    // Delta16 timestamp accumulation
    const rawDelta = buildBatchPayload({
        flags: STREAM_BATCH_FLAG_DELTA_TS,
        sessionId: 5,
        frameSeq: 11,
        firstSampleIdx: 102,
        baseTsUs: 5000000n,
        varSizes: [4],
        records: [
            { ts: 0, values: [10] },
            { ts: 100, values: [20] },
            { ts: 105, values: [30] }
        ]
    });
    const decodedDelta = parseStreamBatch(rawDelta, [4]);
    assert.strictEqual(decodedDelta.deltaTs, true);
    assert.deepStrictEqual(
        decodedDelta.samples.map((s) => s.tsUs),
        [5000000n, 5000100n, 5000205n]
    );
});

scenario("Near-DAP streams fixed graph members without treating a runtime root as the scalar", () => {
    const address = 0x24000000;
    const item = {
        name: "sensor.euler.data[2]",
        address,
        size: 64,
        type: "f32",
        runtimeExpanded: [],
        runtimeRanges: [{ start: address, end: address + 64 }],
        runtimeSegments: [
            { kind: "member", name: "euler" },
            { kind: "member", name: "data" },
            { kind: "index", index: 2 }
        ],
        runtimeLayout: {
            root: 0,
            types: [
                {
                    kind: "class",
                    byteSize: 64,
                    fields: [
                        { name: "euler", offset: 16, type: 1 },
                        { name: "other", offset: 0, type: 4 }
                    ]
                },
                { kind: "struct", byteSize: 16, fields: [{ name: "data", offset: 4, type: 2 }] },
                { kind: "array", byteSize: 12, count: 3, target: 3 },
                { kind: "scalar", byteSize: 4, watchType: "f32" },
                { kind: "pointer", byteSize: 4, target: 1 }
            ]
        }
    };
    const plan = compileNearDapPlan({ graphItems: [item], frequencyHz: 200 });
    assert.deepStrictEqual(plan.streamVars, [{ addr: address + 28, size: 4, isDpReg: false }]);
    assert.strictEqual(plan.reads[0].name, item.name);
    assert.strictEqual(plan.hostItems.length, 0);
    const fallback = (watch, options = {}) => {
        const result = compileNearDapPlan({ graphItems: [watch], ...options });
        assert.deepStrictEqual(result.streamVars, []);
        assert.deepStrictEqual(result.hostItems, [watch]);
    };
    fallback(item, { sidebarItems: [item] });
    fallback(item, { maxVars: 0 });
    for (const changes of [
        { runtimeReferencePath: true },
        { runtimeSeparateRead: true },
        { runtimeExpanded: [""] },
        { runtimeRanges: [] },
        { type: "u32" },
        { address: 0xfffffff0 },
        { isComposite: true }
    ])
        fallback({ ...item, ...changes });
    for (const mutate of [
        (w) => (w.runtimeSegments[2].index = 3),
        (w) => (w.runtimeSegments[2].index = -1),
        (w) => (w.runtimeSegments[1].kind = "dereference"),
        (w) => (w.runtimeLayout.types[0].fields[0].offset = 52),
        (w) => (w.runtimeLayout.types[1].fields[0].virtual = true),
        (w) => (w.runtimeLayout.types[1].fields[0].bitSize = 1),
        (w) => (w.runtimeLayout.types[1].fields[0].expression = [1]),
        (w) => (w.runtimeLayout.types[1].kind = "reference"),
        (w) => (w.runtimeLayout.types[1].kind = "pointer"),
        (w) => (w.runtimeLayout.types[1].stl = "vector"),
        (w) => (w.runtimeLayout.types[2].count = 4),
        (w) => (w.runtimeLayout.types[3].enumInfo = {})
    ]) {
        const watch = structuredClone(item);
        mutate(watch);
        fallback(watch);
    }
});

scenario(
    "compileNearDapPlan packs 8-byte scalars, merges overlaps, routes runtime vars to hostItems, and decodes batches",
    () => {
        const plan = compileNearDapPlan({
            graphItems: [
                { name: "counter", address: 0x20000000, size: 4 },
                { name: "dbl", address: 0x20000008, size: 8 },
                { name: "ptrObj", address: 0x20000100, size: 4, runtimeLayout: { kind: "pointer" } }
            ],
            sidebarItems: [
                { name: "counter", address: 0x20000000, size: 4 },
                { name: "byteVal", address: 0x20000001, size: 1 }
            ],
            ramSectionRanges: [{ start: 0x20000000, end: 0x20020000 }],
            frequencyHz: 1000,
            unlimited: false
        });
        assert.strictEqual(plan.supported, true);
        assert.strictEqual(plan.sampleRateHz, 1000);
        assert.strictEqual(plan.useDeltaTs, true);
        // counter(0x20000000..4) + byteVal(0x20000001..2) merge into one 4-byte slot; dbl splits into two 4-byte slots -> 3 slots total
        assert.strictEqual(plan.streamVars.length, 3);
        assert.strictEqual(plan.hostItems.length, 1);
        assert.strictEqual(plan.hostItems[0].name, "ptrObj");

        const sync = {
            probeBaseUs: null,
            hostBaseMs: null,
            lastDeliveredUs: null,
            lastFrameSeq: null,
            lastEndSampleIdx: null
        };
        const batch1 = parseStreamBatch(
            buildBatchPayload({
                flags: STREAM_BATCH_FLAG_DELTA_TS,
                sessionId: 1,
                frameSeq: 0,
                firstSampleIdx: 0,
                baseTsUs: 100000n,
                varSizes: plan.varSizes,
                records: [
                    { ts: 0, values: [0x11223344, 0x00000000, 0x3ff00000] },
                    { ts: 1000, values: [0x55667788, 0x00000000, 0x40000000] }
                ]
            }),
            plan.varSizes
        );
        const out1 = decodeStreamBatchToFrames(batch1, plan, sync, 5000);
        assert.strictEqual(out1.gaps.length, 0);
        assert.strictEqual(out1.frames.length, 2);
        assert.ok(Math.abs(out1.frames[1].t - out1.frames[0].t - 1.0) < 0.002);
        const f0 = Object.fromEntries(out1.frames[0].samples.map((s) => [s.name, s]));
        assert.strictEqual(f0.counter.bytes.readUInt32LE(0), 0x11223344);
        assert.strictEqual(f0.byteVal.bytes[0], 0x33); // byte offset 1 inside 0x11223344 LE
        assert.strictEqual(f0.dbl.bytes.readDoubleLE(0), 1.0);
        // Sidebar decimated (sidebarDiv = 50 at 1000 Hz -> due at idx 0, not at idx 1)
        assert.strictEqual(f0.counter.sidebar, true);
        const f1 = Object.fromEntries(out1.frames[1].samples.map((s) => [s.name, s]));
        assert.strictEqual(f1.counter.sidebar, false);
        assert.strictEqual(f1.byteVal, undefined);

        // Contiguous batch with benign timer overrun preserves continuous waveform (no chart gap)
        const batchOvr = parseStreamBatch(
            buildBatchPayload({
                flags: STREAM_BATCH_FLAG_DELTA_TS | STREAM_BATCH_FLAG_OVERRUN,
                sessionId: 1,
                frameSeq: 1,
                firstSampleIdx: 2,
                baseTsUs: 102500n,
                varSizes: plan.varSizes,
                records: [{ ts: 0, values: [0x11223344, 0, 0x3ff00000] }]
            }),
            plan.varSizes
        );
        const outOvr = decodeStreamBatchToFrames(batchOvr, plan, sync, 5003);
        assert.strictEqual(outOvr.gaps.length, 0);
        assert.strictEqual(outOvr.frames.length, 1);

        // Sequence gap + overrun + SWD error handling
        const batchGap = parseStreamBatch(
            buildBatchPayload({
                flags: STREAM_BATCH_FLAG_DELTA_TS | STREAM_BATCH_FLAG_OVERRUN | STREAM_BATCH_FLAG_SWD_ERR,
                sessionId: 1,
                frameSeq: 3,
                firstSampleIdx: 12,
                baseTsUs: 112000n,
                varSizes: plan.varSizes,
                records: [{ ts: 0, values: [0, 0, 0] }]
            }),
            plan.varSizes
        );
        const outGap = decodeStreamBatchToFrames(batchGap, plan, sync, 5015);
        assert.strictEqual(outGap.gaps.length, 1);
        assert.strictEqual(outGap.gaps[0].reason, "neardap_frame_loss");
        assert.strictEqual(outGap.gaps[0].droppedFrames, 9);
        assert.strictEqual(outGap.frames[0].samples[0].failed, true);

        // Single-variable fast path produces zero-copy Buffer views sharing the exact unpooled payload backing store
        const fastPlan = compileNearDapPlan({
            graphItems: [{ name: "uwTick", address: 0x20000000, size: 4 }],
            sidebarItems: [{ name: "uwTick", address: 0x20000000, size: 4 }],
            frequencyHz: 25000
        });
        assert.strictEqual(fastPlan.supported, true);
        assert.strictEqual(fastPlan.useDeltaTs, true);
        const fastRaw = buildBatchPayload({
            flags: STREAM_BATCH_FLAG_DELTA_TS,
            sessionId: 7,
            frameSeq: 0,
            firstSampleIdx: 0,
            baseTsUs: 500000n,
            varSizes: fastPlan.varSizes,
            records: [
                { ts: 0, values: [1234] },
                { ts: 40, values: [1235] }
            ]
        });
        const fastParser = new BinFrameParser();
        fastParser.push(encodeBinFrame(BIN_CMD_STREAM_DATA, 1, fastRaw, 0, BIN_STREAM_MAX_PAYLOAD));
        const fastFrame = fastParser.popFrame();
        assert.strictEqual(fastFrame.payload.buffer.byteLength, fastRaw.length, "unpooled exact-size ArrayBuffer");
        const fastBatch = parseStreamBatch(fastFrame.payload, fastPlan.varSizes);
        const fastSync = {
            probeBaseUs: null,
            hostBaseMs: null,
            lastDeliveredUs: null,
            lastFrameSeq: null,
            lastEndSampleIdx: null
        };
        const fastOut = decodeStreamBatchToFrames(fastBatch, fastPlan, fastSync, 1000);
        assert.strictEqual(fastOut.frames.length, 2);
        assert.strictEqual(fastOut.frames[0].samples[0].bytes.readUInt32LE(0), 1234);
        assert.strictEqual(fastOut.frames[1].samples[0].bytes.readUInt32LE(0), 1235);
        assert.strictEqual(
            fastOut.frames[0].samples[0].bytes.buffer,
            fastFrame.payload.buffer,
            "zero-copy view into shared batch payload"
        );
        assert.strictEqual(fastOut.frames[1].samples[0].bytes.buffer, fastFrame.payload.buffer);

        // Unlimited mode & sub-1 Hz decimation & invalid plan checks
        const unlim = compileNearDapPlan({
            graphItems: [{ name: "a", address: 0x20000000, size: 4 }],
            unlimited: true,
            unlimitedFrequencyHz: 15000
        });
        assert.strictEqual(unlim.supported, true);
        assert.strictEqual(unlim.unlimitedActive, true);
        assert.strictEqual(unlim.sampleRateHz, 15000);

        const slow = compileNearDapPlan({
            graphItems: [{ name: "a", address: 0x20000000, size: 4 }],
            frequencyHz: 0.5
        });
        assert.strictEqual(slow.supported, true);
        assert.strictEqual(slow.sampleRateHz, 1);
        assert.strictEqual(slow.useDeltaTs, false);
        assert.strictEqual(slow.reads[0].graphDiv, 2);

        assert.strictEqual(compileNearDapPlan({ graphItems: [] }).supported, false);
        assert.strictEqual(
            compileNearDapPlan({ graphItems: [{ name: "bad", address: 0xfffffffc, size: 8 }] }).supported,
            false
        );

        // Non-RAM-section (Flash/custom), unaligned scalars, odd widths, and zero-size runtime objects compile cleanly
        const flexible = compileNearDapPlan({
            graphItems: [
                { name: "uwTick", address: 0x20000000, size: 4 },
                { name: "roConst", address: 0x08001000, size: 4 },
                { name: "packedU32", address: 0x20000101, size: 4 },
                { name: "odd3B", address: 0x20000200, size: 3 },
                { name: "cppObj", address: 0x20000300, size: 0, runtimeLayout: { root: 0, types: [] } }
            ],
            ramSectionRanges: [{ start: 0x20000000, end: 0x20020000 }],
            frequencyHz: 1000
        });
        assert.strictEqual(flexible.supported, true);
        assert.strictEqual(flexible.reads.length, 4);
        assert.strictEqual(flexible.hostItems.length, 1);
        assert.strictEqual(flexible.hostItems[0].name, "cppObj");

        // Unlimited mode delegates actual max rate calculation to firmware via autoMaxRate + ceiling
        const unlim1 = compileNearDapPlan({
            graphItems: [{ name: "v1", address: 0x20000000, size: 4 }],
            unlimited: true,
            unlimitedFrequencyHz: 25000
        });
        const unlimUncapped = compileNearDapPlan({
            graphItems: [
                { name: "v1", address: 0x20000000, size: 4 },
                { name: "v2", address: 0x20000100, size: 4 }
            ],
            unlimited: true,
            unlimitedFrequencyHz: 0
        });
        assert.strictEqual(unlim1.autoMaxRate, true);
        assert.strictEqual(unlim1.sampleRateHz, 25000);
        assert.strictEqual(unlim1.useDeltaTs, true);
        assert.strictEqual(unlimUncapped.autoMaxRate, true);
        assert.strictEqual(unlimUncapped.sampleRateHz, 0);
        assert.strictEqual(unlimUncapped.useDeltaTs, true);
        const autoRateReq = encodeStreamStartReq([{ addr: 0x20000000, size: 4 }], 0, {
            flags: STREAM_FLAG_AUTO_MAX_RATE | STREAM_FLAG_DELTA_TS
        });
        assert.strictEqual(autoRateReq.readUInt32LE(4), 0);
        assert.ok((autoRateReq[2] & STREAM_FLAG_AUTO_MAX_RATE) !== 0);
    }
);

scenario(
    "Near-DAP protocol and planner support up to 48 hardware stream slots with overflow spill and batch floor",
    () => {
        assert.strictEqual(STREAM_MAX_VARS, 48);

        // 48 contiguous u32 variables fit completely in hardware slots and a single 512 B STREAM_START packet.
        const vars48Contig = Array.from({ length: 48 }, (_, i) => ({
            name: `c${i}`,
            address: 0x20000000 + i * 4,
            size: 4
        }));
        const plan48 = compileNearDapPlan({
            graphItems: vars48Contig,
            sidebarItems: vars48Contig,
            unlimited: true,
            unlimitedFrequencyHz: 25000,
            maxBatchBytes: 128 // intentionally smaller than one 194 B record -> must be floored cleanly
        });
        assert.strictEqual(plan48.supported, true);
        assert.strictEqual(plan48.streamVars.length, 48);
        assert.strictEqual(plan48.hostItems.length, 0);
        assert.strictEqual(plan48.useDeltaTs, true);
        assert.ok(
            plan48.maxBatchBytes >= STREAM_BATCH_HDR_SIZE + 2 + 48 * 4,
            `batch floored to ${plan48.maxBatchBytes}`
        );
        assert.strictEqual(plan48.autoMaxRate, true);
        assert.strictEqual(plan48.sampleRateHz, 25000);

        const req48 = encodeStreamStartReq(plan48.streamVars, plan48.sampleRateHz, {
            flags: STREAM_FLAG_AUTO_ATTACH | STREAM_FLAG_DELTA_TS,
            maxBatchBytes: 1200
        });
        assert.strictEqual(req48.length, 24 + 48 * 8);
        assert.ok(req48.length <= DAP_PACKET_SIZE);
        assert.strictEqual(req48[3], 48);

        // Reject 49 variables at the protocol encoder boundary.
        assert.throws(() => encodeStreamStartReq([...plan48.streamVars, { addr: 0x20000300, size: 4 }], 500), {
            code: "NEARDAP_INVALID_ARG"
        });

        // Decode a 6-sample batch of 48 u32 variables (1188 B <= 1200 B).
        const raw48 = buildBatchPayload({
            flags: STREAM_BATCH_FLAG_DELTA_TS,
            sessionId: 12,
            frameSeq: 0,
            firstSampleIdx: 0,
            baseTsUs: 1000000n,
            varSizes: plan48.varSizes,
            records: Array.from({ length: 6 }, (_, s) => ({
                ts: s === 0 ? 0 : 1200,
                values: Array.from({ length: 48 }, (_, v) => s * 1000 + v)
            }))
        });
        assert.strictEqual(raw48.length, STREAM_BATCH_HDR_SIZE + 6 * (2 + 48 * 4));
        const batch48 = parseStreamBatch(raw48, plan48.varSizes);
        const sync48 = {
            probeBaseUs: null,
            hostBaseMs: null,
            lastDeliveredUs: null,
            lastFrameSeq: null,
            lastEndSampleIdx: null
        };
        const decoded48 = decodeStreamBatchToFrames(batch48, plan48, sync48, 2000);
        assert.strictEqual(decoded48.frames.length, 6);
        assert.strictEqual(decoded48.frames[5].samples.length, 48);
        assert.strictEqual(decoded48.frames[5].samples[47].bytes.readUInt32LE(0), 5047);

        // 50 discrete u32 variables: 48 hardware slots + 2 overflow items routed to hostItems.
        const vars50Discrete = Array.from({ length: 50 }, (_, i) => ({
            name: `d${i}`,
            address: 0x20000000 + i * 0x40,
            size: 4
        }));
        const plan50 = compileNearDapPlan({
            graphItems: vars50Discrete,
            unlimited: true,
            unlimitedFrequencyHz: 25000
        });
        assert.strictEqual(plan50.supported, true);
        assert.strictEqual(plan50.streamVars.length, 48);
        assert.strictEqual(plan50.hostItems.length, 2);
        assert.deepStrictEqual(
            plan50.hostItems.map((i) => i.name),
            ["d48", "d49"]
        );
        assert.strictEqual(plan50.autoMaxRate, true);
    }
);

scenario(
    "v4 protocol codecs handle 58B status, inline MEM_OP, keepalive, RING_DROP, FAULT_ISOLATED, scan, ExecuteCommands, mDNS, and AT/UDP parsers",
    () => {
        // 58-byte Protocol v4 status payload (including boardMode, sideAndWifi, recommendedPipeline, and wifiIp)
        const s58 = Buffer.alloc(BIN_STATUS_PAYLOAD_SIZE);
        s58[0] = BIN_PROTO_VERSION;
        s58[1] = 0xcf; // includes peer_pinned + stream_supported
        s58.writeUInt16LE(1024, 2);
        s58.writeUInt32LE(2000000, 4);
        s58[8] = BIN_MODE_WIFI;
        s58[9] = 0x05; // INITIATOR + wifi_saved
        s58[10] = 5; // READY
        s58[11] = 2; // 4M
        s58[12] = 10;
        s58.writeUInt16LE(12, 13);
        s58.writeUInt16LE(1500, 15);
        Buffer.from("E2BB006329A6", "hex").copy(s58, 17);
        Buffer.from("E2826BF1714E", "hex").copy(s58, 23);
        Buffer.from("E2826BF1714E", "hex").copy(s58, 29);
        s58[35] = 0;
        s58[36] = 4;
        s58[37] = 0;
        s58[38] = 48;
        s58[39] = 2; // SLE
        s58.writeInt8(-26, 40);
        s58.writeUInt16LE(0xffff, 41);
        s58[43] = 3; // READY
        s58.writeInt8(-58, 44);
        Buffer.from("1b1e152\0", "ascii").copy(s58, 45);
        s58[53] = 3;
        s58[54] = 192;
        s58[55] = 168;
        s58[56] = 1;
        s58[57] = 77;

        const parsed58 = parseBinStatus(s58);
        assert.strictEqual(parsed58.protoVer, 4);
        assert.strictEqual(parsed58.boardMode, "WIFI");
        assert.strictEqual(parsed58.sleLinkSide, "INITIATOR");
        assert.strictEqual(parsed58.wifiSaved, true);
        assert.strictEqual(parsed58.wifiIp, "192.168.1.77");
        assert.strictEqual(parsed58.wifiEndpoint, "192.168.1.77:4441");
        assert.strictEqual(parsed58.fwVersion, "0.4.0");
        assert.strictEqual(parsed58.maxStreamVars, 48);
        assert.strictEqual(parsed58.swdOwner, "SLE");
        assert.strictEqual(parsed58.sleRssi, -26);
        assert.strictEqual(parsed58.features, 0xffff);
        assert.ok((parsed58.features & FW_FEAT_STREAM_MEM_OP) !== 0);
        assert.ok((parsed58.features & FW_FEAT_WIRED_SESSION_PAUSE) !== 0);
        assert.ok((parsed58.features & FW_FEAT_SESSION_PROFILE) !== 0);
        assert.ok((parsed58.features & FW_FEAT_STREAM_AUTO_RATE) !== 0);
        assert.ok((parsed58.features & FW_FEAT_WIFI_STATUS_FRAME) !== 0);
        assert.ok((parsed58.features & FW_FEAT_SYMMETRIC_SLE) !== 0);
        assert.strictEqual(parsed58.wifiState, "READY");
        assert.strictEqual(parsed58.wifiRssi, -58);
        assert.strictEqual(parsed58.gitSha, "1b1e152");
        assert.strictEqual(parsed58.recommendedPipeline, 3);

        // 0 dBm means unavailable -> null; recommendedPipeline 0 clamps to 1
        s58.writeInt8(0, 40);
        s58.writeInt8(0, 44);
        s58[53] = 0;
        const parsedZeroRssi = parseBinStatus(s58);
        assert.strictEqual(parsedZeroRssi.sleRssi, null);
        assert.strictEqual(parsedZeroRssi.wifiRssi, null);
        assert.strictEqual(parsedZeroRssi.recommendedPipeline, 1);

        // AT+E5STAT? and AT+E5MODE? parsers
        assert.strictEqual(parseAtModeLine("+E5MODE:IDLE"), "IDLE");
        assert.strictEqual(parseAtModeLine("+E5MODE:SLE"), "SLE");
        assert.strictEqual(parseAtModeLine("+E5MODE:HOST"), null);
        const stat = parseAtStatLine(
            "+E5STAT:WIFI,E2BB006329A6,0.4.0,1b1e152,OFF,NONE,ANY,0,READY,192.168.1.77,1,-52,WIFI,FFFF,4C61625F4150"
        );
        assert.ok(stat);
        assert.strictEqual(stat.boardMode, "WIFI");
        assert.strictEqual(stat.localMac, "E2BB006329A6");
        assert.strictEqual(stat.peerMac, "");
        assert.strictEqual(stat.wifiIp, "192.168.1.77");
        assert.strictEqual(stat.wifiEndpoint, "192.168.1.77:4441");
        assert.strictEqual(stat.wifiSaved, true);
        assert.strictEqual(stat.wifiSsid, "Lab_AP");

        // mDNS PTR query encoder and PTR+SRV+TXT+A response parser
        const query = encodeMdnsPtrQuery();
        assert.strictEqual(query.readUInt16BE(4), 1);
        assert.ok(query.includes(Buffer.from("_neardap", "ascii")));

        const encName = (n) =>
            Buffer.concat([
                ...n.split(".").map((s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s, "ascii")])),
                Buffer.from([0])
            ]);
        const srvName = encName("_neardap._tcp.local");
        const instName = encName("neardap-6329a6._neardap._tcp.local");
        const hostName = encName("neardap-6329a6.local");
        const txtEntries = ["v=1", "mac=E2BB006329A6", "busy=1", "fw=0.4.0"].map((s) =>
            Buffer.concat([Buffer.from([s.length]), Buffer.from(s, "ascii")])
        );
        const txtRdata = Buffer.concat(txtEntries);
        const srvRdata = Buffer.concat([Buffer.from([0, 0, 0, 0, 0x11, 0x59]), hostName]); // port 4441
        const rr = (name, type, rdata) => {
            const h = Buffer.alloc(10);
            h.writeUInt16BE(type, 0);
            h.writeUInt16BE(1, 2);
            h.writeUInt32BE(120, 4);
            h.writeUInt16BE(rdata.length, 8);
            return Buffer.concat([name, h, rdata]);
        };
        const mdnsHdr = Buffer.from([0, 0, 0x84, 0x00, 0, 0, 0, 4, 0, 0, 0, 0]);
        const mdnsRsp = Buffer.concat([
            mdnsHdr,
            rr(srvName, 12, instName),
            rr(instName, 33, srvRdata),
            rr(instName, 16, txtRdata),
            rr(hostName, 1, Buffer.from([192, 168, 1, 77]))
        ]);
        const parsedMdns = parseMdnsNearDapReply(mdnsRsp, "192.168.1.77");
        assert.ok(parsedMdns);
        assert.strictEqual(parsedMdns.mac, "E2BB006329A6");
        assert.strictEqual(parsedMdns.host, "192.168.1.77");
        assert.strictEqual(parsedMdns.port, 4441);
        assert.strictEqual(parsedMdns.busy, true);
        assert.strictEqual(parsedMdns.fwVersion, "0.4.0");
        assert.strictEqual(parsedMdns.source, "mdns");

        // BIN_CMD_SCAN binary response parsing & RSSI sorting
        const scanBuf = Buffer.alloc(2 + 2 * BIN_SCAN_ENTRY_SIZE);
        scanBuf[0] = 2;
        scanBuf[1] = 1;
        Buffer.from("E2826BF1714E", "hex").copy(scanBuf, 2);
        scanBuf.writeInt8(-64, 8);
        scanBuf[9] = 0;
        scanBuf.writeUInt32LE(90, 16);
        Buffer.from("A4C138001122", "hex").copy(scanBuf, 20);
        scanBuf.writeInt8(-38, 26);
        scanBuf[27] = 1;
        Buffer.from("E2BB006329A6", "hex").copy(scanBuf, 28);
        scanBuf.writeUInt32LE(25, 34);
        const scan = parseBinScanResponse(scanBuf);
        assert.strictEqual(scan.active, true);
        assert.strictEqual(scan.targets.length, 2);
        assert.strictEqual(scan.targets[0].mac, "A4C138001122");
        assert.strictEqual(scan.targets[0].rssi, -38);
        assert.strictEqual(scan.targets[0].pinnedTo, "E2BB006329A6");
        assert.strictEqual(scan.targets[1].mac, "E2826BF1714E");
        assert.strictEqual(scan.targets[1].pinnedTo, "");
        assert.throws(() => parseBinScanResponse(scanBuf.subarray(0, 10)), { code: "NEARDAP_PROTOCOL" });

        // STREAM_START keepaliveMs & STREAM_FLAG_SKIP_SWD_ERR
        const kaReq = encodeStreamStartReq([{ addr: 0x20000000, size: 4 }], 1000, {
            flags: STREAM_FLAG_AUTO_ATTACH | STREAM_FLAG_SKIP_SWD_ERR,
            keepaliveMs: 5000
        });
        assert.strictEqual(kaReq[2] & STREAM_FLAG_SKIP_SWD_ERR, STREAM_FLAG_SKIP_SWD_ERR);
        assert.strictEqual(kaReq.readUInt16LE(18), 5000);
        const clampedKaReq = encodeStreamStartReq([{ addr: 0x20000000, size: 4 }], 1000, { keepaliveMs: 100 });
        assert.strictEqual(clampedKaReq.readUInt16LE(18), 500);

        // STREAM_SUBCMD_MEM_OP encode/decode & alignment guard
        const memReq = encodeStreamMemOpReq({
            op: STREAM_MEM_OP_WRITE,
            size: 2,
            apIndex: 1,
            addr: 0x20000002,
            value: 0x1234
        });
        assert.strictEqual(memReq[0], STREAM_SUBCMD_MEM_OP);
        assert.strictEqual(memReq[1], STREAM_MEM_OP_WRITE);
        assert.strictEqual(memReq[2], 2);
        assert.strictEqual(memReq[3], 1);
        assert.strictEqual(memReq.readUInt32LE(4), 0x20000002);
        assert.strictEqual(memReq.readUInt32LE(8), 0x1234);
        assert.throws(() => encodeStreamMemOpReq({ op: STREAM_MEM_OP_READ, size: 4, addr: 0x20000002 }), {
            code: "NEARDAP_INVALID_ARG"
        });
        const memRspBuf = Buffer.alloc(STREAM_MEM_OP_RSP_SIZE);
        memRspBuf[0] = STREAM_SUBCMD_MEM_OP;
        memRspBuf[1] = 0;
        memRspBuf[2] = 4;
        memRspBuf[3] = 1;
        memRspBuf.writeUInt32LE(0x20000000, 4);
        memRspBuf.writeUInt32LE(0xdeadbeef, 8);
        assert.deepStrictEqual(parseStreamMemOpRsp(memRspBuf), {
            subcmd: STREAM_SUBCMD_MEM_OP,
            status: 0,
            size: 4,
            ack: 1,
            addr: 0x20000000,
            value: 0xdeadbeef
        });

        // STREAM_STATS lastErrVarIdx / lastErrAck (including legacy zero-reserved safety)
        const legacyStats = Buffer.alloc(STREAM_STATS_RSP_SIZE);
        assert.strictEqual(parseStreamTargetStats(legacyStats).lastErrVarIdx, null);
        assert.strictEqual(parseStreamTargetStats(legacyStats).lastErrAck, 0);
        const faultStats = Buffer.alloc(STREAM_STATS_RSP_SIZE);
        faultStats[6] = 1;
        faultStats[7] = 4; // FAULT
        assert.strictEqual(parseStreamTargetStats(faultStats).lastErrVarIdx, 1);
        assert.strictEqual(parseStreamTargetStats(faultStats).lastErrAck, 4);

        // STREAM_BATCH_FLAG_RING_DROP
        const ringDropBatch = parseStreamBatch(
            buildBatchPayload({
                flags: STREAM_BATCH_FLAG_DELTA_TS | STREAM_BATCH_FLAG_RING_DROP,
                varSizes: [4],
                records: [{ ts: 0, values: [99] }]
            }),
            [4]
        );
        assert.strictEqual(ringDropBatch.hadRingDrop, true);

        // ID_DAP_ExecuteCommands (0x7F): count=2 -> DAP_Info(0x00, 0xF0) [2B] + DAP_Delay(0x09, 10) [3B] = 7B
        assert.strictEqual(dapCommandLength(Buffer.from([0x7f, 0x02, 0x00, 0xf0, 0x09, 0x0a, 0x00, 0xff, 0xff])), 7);

        // AT+E5VER? (7-field P1 and 10-field #11/#12), +E5WIFIINFO:, UDP NEARDAP!1 discovery, RSSI tiers
        assert.deepStrictEqual(parseAtVerLine("+E5VER:0.2.0,2,512,48,SLE,-26,003F"), {
            fwVersion: "0.2.0",
            protoVer: 2,
            packetSize: 512,
            maxStreamVars: 48,
            swdOwner: "SLE",
            sleRssi: -26,
            features: 0x003f,
            wifiState: "",
            wifiRssi: null,
            gitSha: ""
        });
        assert.deepStrictEqual(parseAtVerLine("+E5VER:0.2.0,2,512,48,NONE,0,007F,READY,-52,1b1e152"), {
            fwVersion: "0.2.0",
            protoVer: 2,
            packetSize: 512,
            maxStreamVars: 48,
            swdOwner: "NONE",
            sleRssi: null,
            features: 0x007f,
            wifiState: "READY",
            wifiRssi: -52,
            gitSha: "1b1e152"
        });
        assert.deepStrictEqual(parseAtWifiInfoLine("+E5WIFIINFO:AUTH_FAIL,-61,6,192.168.1.100,0,2,1"), {
            reason: "AUTH_FAIL",
            rssi: -61,
            channel: 6,
            peerIpv4: "192.168.1.100",
            clientConnected: false,
            deniedCount: 2,
            saved: true
        });
        assert.deepStrictEqual(
            parseWifiDiscoveryReply("NEARDAP!1,E2826BF1714E,192.168.1.50,4441,-48,6,0\n", "192.168.1.50"),
            {
                mac: "E2826BF1714E",
                host: "192.168.1.50",
                port: 4441,
                rssi: -48,
                channel: 6,
                busy: false,
                state: "READY",
                endpoint: "192.168.1.50:4441",
                address: "192.168.1.50"
            }
        );
        assert.strictEqual(parseWifiDiscoveryReply("INVALID", "192.168.1.50"), null);

        assert.strictEqual(classifyRssiLevel(-26), "excellent");
        assert.strictEqual(classifyRssiLevel(-55), "excellent");
        assert.strictEqual(classifyRssiLevel(-56), "good");
        assert.strictEqual(classifyRssiLevel(-70), "good");
        assert.strictEqual(classifyRssiLevel(-71), "fair");
        assert.strictEqual(classifyRssiLevel(-82), "fair");
        assert.strictEqual(classifyRssiLevel(-83), "weak");
        assert.strictEqual(classifyRssiLevel(0), "unavailable");
        assert.strictEqual(classifyRssiLevel(null), "unavailable");
        assert.strictEqual(classifyRssiLevel(undefined), "unavailable");
    }
);

scenario("v4 STREAM_FLAG_ISOLATE_FAULT, FAULT_ISOLATED batch flag, and STG2 faultedVarMask decode", () => {
    assert.strictEqual(BIN_CMD_SET_MODE, 0x12);
    assert.strictEqual(BIN_SESSION_PROFILE_DEFAULT, 0);
    assert.strictEqual(BIN_SESSION_PROFILE_FLASH, 1);
    assert.strictEqual(BIN_SESSION_PROFILE_DEBUG_RTT, 2);
    assert.strictEqual(BIN_SESSION_PROFILE_STREAM, 3);
    assert.strictEqual(FW_FEAT_HIGH_RATE_STOP_SAFE, 1 << 7);

    const isoReq = encodeStreamStartReq(
        [
            { addr: 0x20000000, size: 4 },
            { addr: 0x60000000, size: 4 }
        ],
        1000,
        { flags: STREAM_FLAG_ISOLATE_FAULT | STREAM_FLAG_DELTA_TS }
    );
    assert.ok((isoReq[2] & STREAM_FLAG_ISOLATE_FAULT) !== 0);

    const plan = compileNearDapPlan({
        graphItems: [
            { name: "okVar", address: 0x20000000, size: 4 },
            { name: "badVar", address: 0x60000000, size: 4 }
        ],
        frequencyHz: 1000
    });
    const records = buildBatchPayload({
        flags: STREAM_BATCH_FLAG_DELTA_TS | STREAM_BATCH_FLAG_FAULT_ISOLATED | STREAM_BATCH_FLAG_FAULT_MASK,
        sessionId: 9,
        frameSeq: 0,
        firstSampleIdx: 0,
        baseTsUs: 100000n,
        varSizes: [4, 4],
        records: [{ ts: 0, values: [0x12345678, 0] }]
    });
    assert.throws(() => parseStreamBatch(records, [4, 4]), { code: "NEARDAP_PROTOCOL" });
    const trailer = Buffer.alloc(10);
    trailer.writeBigUInt64LE(2n);
    trailer[8] = 1;
    trailer[9] = 4;
    const isoBatch = parseStreamBatch(Buffer.concat([records, trailer]), [4, 4]);
    assert.strictEqual(isoBatch.faultIsolated, true);
    assert.strictEqual(isoBatch.faultedVarMask, 2n);
    assert.strictEqual(isoBatch.lastErrAck, 4);
    const sync = {
        probeBaseUs: null,
        hostBaseMs: null,
        lastDeliveredUs: null,
        lastFrameSeq: null,
        lastEndSampleIdx: null
    };
    const decoded = decodeStreamBatchToFrames(isoBatch, plan, sync, 2000, isoBatch.faultedVarMask);
    assert.strictEqual(decoded.frames.length, 1);
    const byName = Object.fromEntries(decoded.frames[0].samples.map((s) => [s.name, s]));
    assert.strictEqual(byName.okVar.failed, false);
    assert.strictEqual(byName.okVar.bytes.readUInt32LE(0), 0x12345678);
    assert.strictEqual(byName.badVar.failed, true);
    assert.strictEqual(byName.badVar.bytes, null);

    // STG2 32-byte extension with 64-bit faultedVarMask at offset 88..95
    const stg2 = Buffer.alloc(STREAM_STATS_RSP_SIZE + 32);
    stg2.write("STG2", 64, "ascii");
    stg2.writeUInt32LE(4, 68);
    stg2.writeBigUInt64LE((1n << 1n) | (1n << 40n), 88);
    const parsedStg2 = parseStreamTargetStats(stg2);
    assert.strictEqual(parsedStg2.batchesDroppedRing, 4);
    assert.strictEqual(parsedStg2.faultedVarMask, (1n << 1n) | (1n << 40n));
});

scenario("Firmware protocol constants align on BIN_MODE_*, 1452-byte MSS stream payload, and 100 kHz ceiling", () => {
    assert.strictEqual(BIN_MODE_IDLE, 0);
    assert.strictEqual(BIN_MODE_WIRED, 1);
    assert.strictEqual(BIN_MODE_SLE, 2);
    assert.strictEqual(BIN_MODE_WIFI, 3);
    assert.strictEqual(BIN_MODE_UNPAIR, 4);
    assert.strictEqual(BOARD_MODES[BIN_MODE_IDLE], "IDLE");
    assert.strictEqual(BOARD_MODES[BIN_MODE_WIRED], "WIRED");
    assert.strictEqual(BOARD_MODES[BIN_MODE_SLE], "SLE");
    assert.strictEqual(BOARD_MODES[BIN_MODE_WIFI], "WIFI");
    assert.strictEqual(BIN_STREAM_MAX_PAYLOAD, 1452);
    assert.strictEqual(STREAM_MAX_RATE_HZ, 100000);

    // Full 1452-byte stream batch passes both UART BinFrameParser and Wi-Fi TcpDapFrameParser.
    const mssPayload = Buffer.alloc(1452, 0x5c);
    const binFrame = encodeBinFrame(BIN_CMD_STREAM_DATA, 99, mssPayload, 0, BIN_STREAM_MAX_PAYLOAD);
    const binParser = new BinFrameParser();
    binParser.push(binFrame);
    const parsedBin = binParser.popFrame();
    assert.ok(parsedBin);
    assert.strictEqual(parsedBin.payload.length, 1452);

    const tcpFrame = encodeTcpDapPacket(mssPayload, TCP_STREAM_DATA_TYPE, 7);
    const tcpParser = new TcpDapFrameParser();
    tcpParser.push(tcpFrame);
    const parsedTcp = tcpParser.popFrame();
    assert.ok(parsedTcp);
    assert.strictEqual(parsedTcp.payload.length, 1452);

    // Stream start accepts 100 kHz and 1452-byte maxBatchBytes.
    const startReq = encodeStreamStartReq([{ addr: 0x20000000, size: 4 }], 100000, { maxBatchBytes: 1452 });
    assert.strictEqual(startReq.readUInt32LE(4), 100000);
    assert.strictEqual(startReq.readUInt16LE(12), 1452);
});

scenario("DAP_PACKET_SIZE 1024 B frames encode, parse, and trim 254-word DAP_TransferBlock writes", () => {
    assert.strictEqual(DAP_PACKET_SIZE, 1024);
    const payload1024 = Buffer.alloc(1024, 0x3a);
    const frame = encodeBinFrame(BIN_CMD_DAP_SLE, 77, payload1024, 0);
    const parser = new BinFrameParser();
    parser.push(frame);
    const parsed = parser.popFrame();
    assert.ok(parsed);
    assert.strictEqual(parsed.seq, 77);
    assert.deepStrictEqual(parsed.payload, payload1024);
    assert.throws(() => encodeBinFrame(BIN_CMD_DAP_SLE, 78, Buffer.alloc(1025), 0), { code: "NEARDAP_PROTOCOL" });

    // 254-word DAP_TransferBlock write: 5 + 254 * 4 = 1021 bytes <= 1024 B
    const blockWrite = Buffer.alloc(1024, 0);
    blockWrite[0] = 0x06;
    blockWrite.writeUInt16LE(254, 2);
    blockWrite[4] = 0x00;
    assert.strictEqual(dapCommandLength(blockWrite), 1021);
});

scenario("encodeStreamMemBatchReq and parseStreamMemBatchRsp validate entries, results, and legacy replies", () => {
    assert.strictEqual(FW_FEAT_STREAM_MEM_BATCH, 1 << 8);
    assert.strictEqual(STREAM_SUBCMD_MEM_OP_BATCH, 0x05);
    assert.strictEqual(STREAM_STATUS_VALUE_MISMATCH, 7);

    const req = encodeStreamMemBatchReq(
        [
            { op: STREAM_MEM_OP_EXPECT, size: 4, addr: 0x40020000, value: 0x12345678 },
            { op: STREAM_MEM_OP_WRITE, size: 2, addr: 0x40020004, value: 0xabcd },
            { op: STREAM_MEM_OP_READ, size: 1, addr: 0x40020007 }
        ],
        { apIndex: 2 }
    );
    assert.strictEqual(req.length, 34);
    assert.strictEqual(req[0], STREAM_SUBCMD_MEM_OP_BATCH);
    assert.strictEqual(req[1], 3);
    assert.strictEqual(req[2], 2);
    assert.strictEqual(req[3], 0);
    assert.strictEqual(req[4], STREAM_MEM_OP_EXPECT);
    assert.strictEqual(req[5], 4);
    assert.strictEqual(req.readUInt32LE(6), 0x40020000);
    assert.strictEqual(req.readUInt32LE(10), 0x12345678);
    assert.strictEqual(req[14], STREAM_MEM_OP_WRITE);
    assert.strictEqual(req[15], 2);
    assert.strictEqual(req.readUInt32LE(16), 0x40020004);
    assert.strictEqual(req.readUInt32LE(20), 0xabcd);
    assert.strictEqual(req[24], STREAM_MEM_OP_READ);
    assert.strictEqual(req[25], 1);
    assert.strictEqual(req.readUInt32LE(26), 0x40020007);

    // Invalid count, flags, op, size, and alignment throw NEARDAP_INVALID_ARG.
    assert.throws(() => encodeStreamMemBatchReq([]), { code: "NEARDAP_INVALID_ARG" });
    assert.throws(
        () =>
            encodeStreamMemBatchReq(
                Array.from({ length: STREAM_MEM_BATCH_MAX_OPS + 1 }, () => ({
                    op: STREAM_MEM_OP_READ,
                    size: 4,
                    addr: 0x40020000
                }))
            ),
        { code: "NEARDAP_INVALID_ARG" }
    );
    assert.throws(
        () => encodeStreamMemBatchReq([{ op: STREAM_MEM_OP_READ, size: 4, addr: 0x40020000 }], { flags: 1 }),
        { code: "NEARDAP_INVALID_ARG" }
    );
    assert.throws(() => encodeStreamMemBatchReq([{ op: 9, size: 4, addr: 0x40020000 }]), {
        code: "NEARDAP_INVALID_ARG"
    });
    assert.throws(() => encodeStreamMemBatchReq([{ op: STREAM_MEM_OP_READ, size: 3, addr: 0x40020000 }]), {
        code: "NEARDAP_INVALID_ARG"
    });
    assert.throws(() => encodeStreamMemBatchReq([{ op: STREAM_MEM_OP_READ, size: 4, addr: 0x40020002 }]), {
        code: "NEARDAP_INVALID_ARG"
    });
    assert.throws(() => encodeStreamMemBatchReq([{ op: STREAM_MEM_OP_READ, size: 2, addr: 0x40020001 }]), {
        code: "NEARDAP_INVALID_ARG"
    });

    const rsp = Buffer.alloc(12);
    rsp[0] = STREAM_SUBCMD_MEM_OP_BATCH;
    rsp[1] = STREAM_STATUS_VALUE_MISMATCH;
    rsp[2] = 2;
    rsp[3] = 1;
    rsp.writeUInt32LE(0x11223344, 4);
    rsp.writeUInt32LE(0x55667788, 8);
    assert.deepStrictEqual(parseStreamMemBatchRsp(rsp), {
        subcmd: STREAM_SUBCMD_MEM_OP_BATCH,
        status: STREAM_STATUS_VALUE_MISMATCH,
        completedCount: 2,
        lastAck: 1,
        values: [0x11223344, 0x55667788]
    });

    // Legacy 2-byte [0x05, PARAM_ERR] response parses cleanly for graceful downgrade.
    assert.deepStrictEqual(parseStreamMemBatchRsp(Buffer.from([STREAM_SUBCMD_MEM_OP_BATCH, STREAM_STATUS_PARAM_ERR])), {
        subcmd: STREAM_SUBCMD_MEM_OP_BATCH,
        status: STREAM_STATUS_PARAM_ERR,
        completedCount: 0,
        lastAck: 0,
        values: []
    });

    // Truncated response or mismatched subcmd throws NEARDAP_PROTOCOL.
    assert.throws(() => parseStreamMemBatchRsp(Buffer.from([STREAM_SUBCMD_MEM_OP_BATCH, STREAM_STATUS_OK, 2, 1, 0])), {
        code: "NEARDAP_PROTOCOL"
    });
    assert.throws(() => parseStreamMemBatchRsp(Buffer.from([STREAM_SUBCMD_MEM_OP, 0, 0, 0])), {
        code: "NEARDAP_PROTOCOL"
    });
});

scenario("P2.2 parseStreamTargetStats STG1 stage extension and parseStreamHostStats sleRxSidRejected", () => {
    const ext = Buffer.alloc(STREAM_STATS_RSP_SIZE + 24);
    ext[0] = 2;
    ext[1] = 0;
    ext[6] = 0xff;
    ext.writeUInt16LE(7, 4);
    ext.writeUInt32LE(250, 8);
    ext.writeUInt32LE(10, 20);
    ext.writeUInt32LE(6, 24);
    ext.write("STG1", 64, "ascii");
    ext.writeUInt32LE(1, 68);
    ext.writeUInt32LE(2, 72);
    ext.writeUInt32LE(3, 76);
    ext.writeUInt32LE(2850, 80);
    ext.writeUInt32LE(10, 84);
    const parsedTgt = parseStreamTargetStats(ext);
    assert.strictEqual(parsedTgt.batchesDroppedRing, 1);
    assert.strictEqual(parsedTgt.batchesDroppedTxSubmit, 2);
    assert.strictEqual(parsedTgt.batchesDroppedPreempt, 3);
    assert.strictEqual(parsedTgt.sleCreditWaitUs, 2850);
    assert.strictEqual(parsedTgt.sleTxSubmitOk, 10);

    const hostBuf = Buffer.alloc(48);
    hostBuf.writeUInt16LE(7, 2);
    hostBuf.writeUInt32LE(50, 4);
    hostBuf.writeUInt32LE(13, 28);
    const parsedHost = parseStreamHostStats(hostBuf);
    assert.strictEqual(parsedHost.sleRxSidRejected, 13);
});

console.log("Near-DAP protocol and plan tests passed");
