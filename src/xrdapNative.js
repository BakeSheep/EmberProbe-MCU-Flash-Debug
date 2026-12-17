"use strict";

const fs = require("fs");
const path = require("path");
const { createRequire } = require("module");

const loadPackagedDependency = createRequire(path.join(__dirname, "sampling-timer", "entry.cjs"));
const loadDevelopmentDependency = createRequire(__filename);

const XRDAP_FFI_ABI_VERSION = 2;
const ERR_BUFFER_BYTES = 512;

const ERROR_CODES = Object.freeze({
    [-1]: "XRDAP_INVALID_ARG",
    [-2]: "XRDAP_IO",
    [-3]: "XRDAP_TIMEOUT",
    [-4]: "XRDAP_PROTOCOL",
    [-5]: "XRDAP_STATUS",
    [-6]: "XRDAP_ITEM",
    [-7]: "XRDAP_TARGET",
    [-8]: "XRDAP_BUSY",
    [-9]: "XRDAP_SELECT",
    [-10]: "XRDAP_BUFFER_TOO_SMALL",
    [-99]: "XRDAP_PANIC"
});

function loadKoffi() {
    try {
        return loadPackagedDependency("koffi");
    } catch {
        return loadDevelopmentDependency("koffi");
    }
}

function libraryFileName(platform = process.platform) {
    if (platform === "win32") return "xrdap_ffi.dll";
    if (platform === "darwin") return "libxrdap_ffi.dylib";
    if (platform === "linux") return "libxrdap_ffi.so";
    return null;
}

function resolveXrDapLibraryPath(platform = process.platform, arch = process.arch) {
    const envPath = process.env.XRDAP_FFI_PATH;
    if (envPath && fs.existsSync(envPath)) return envPath;
    const file = libraryFileName(platform);
    if (!file) return null;
    const candidate = path.resolve(__dirname, "..", "resources", "xrdap", `${platform}-${arch}`, file);
    return fs.existsSync(candidate) ? candidate : null;
}

function readErrorBuffer(errBuf) {
    const nul = errBuf.indexOf(0);
    return errBuf.toString("utf8", 0, nul >= 0 ? nul : errBuf.length).trim();
}

const VENDOR_STATUS_PATTERN = /(?:命令|Command)\s+0x([0-9a-f]{2})\s+(?:返回状态|returned status)\s+0x([0-9a-f]{2})/i;

// The FFI reports a vendor-command status only inside the localized message. Parse the command
// and status back out so callers can react to a specific probe status without matching text.
function parseVendorStatus(message) {
    const match = VENDOR_STATUS_PATTERN.exec(String(message || ""));
    if (!match) return null;
    return { command: Number.parseInt(match[1], 16), status: Number.parseInt(match[2], 16) };
}

function makeNativeError(rc, errBuf, fallback) {
    const detail = readErrorBuffer(errBuf) || fallback || `xrdap-ffi error ${rc}`;
    const error = Object.assign(new Error(detail), {
        code: ERROR_CODES[rc] || "XRDAP_NATIVE_ERROR",
        rc,
        command: undefined,
        status: undefined
    });
    if (rc === -5) {
        const vendor = parseVendorStatus(detail);
        if (vendor) {
            error.command = vendor.command;
            error.status = vendor.status;
        }
    }
    return error;
}

function callAsync(fn, ...args) {
    return new Promise((resolve, reject) => {
        fn.async(...args, (err, res) => {
            if (err) reject(err);
            else resolve(res);
        });
    });
}

function decodePackedFrames(buf, writtenFrames, items) {
    const itemCount = items.length;
    const stride = 32 + 8 * itemCount;
    const frames = [];
    if (!writtenFrames || !itemCount) return frames;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (let f = 0; f < writtenFrames; f++) {
        const off = f * stride;
        if (off + stride > buf.byteLength) break;
        const tick = view.getBigUint64(off, true);
        const probeUs = view.getBigUint64(off + 8, true);
        const hostUnixUs = view.getBigInt64(off + 16, true);
        const presentBitmap = view.getUint32(off + 24, true);
        const failBitmap = view.getUint32(off + 28, true);
        const values = new Array(itemCount);
        for (let i = 0; i < itemCount; i++) {
            const bit = (1 << i) >>> 0;
            if ((presentBitmap & bit) === 0) {
                values[i] = null;
                continue;
            }
            if ((failBitmap & bit) !== 0) {
                values[i] = { name: items[i].name, bytes: null, failed: true };
                continue;
            }
            const valOff = off + 32 + i * 8;
            values[i] = {
                name: items[i].name,
                bytes: Buffer.from(buf.subarray(valOff, valOff + items[i].size)),
                failed: false
            };
        }
        frames.push({ tick, probeUs, hostUnixUs, values });
    }
    return frames;
}

function packWriteValue64(item) {
    if (item.bytes !== undefined && item.bytes !== null) {
        const raw = Buffer.isBuffer(item.bytes) ? item.bytes : Buffer.from(item.bytes);
        const le = Buffer.alloc(8);
        raw.copy(le, 0, 0, Math.min(raw.length, 8));
        return le.readBigUInt64LE(0);
    }
    if (typeof item.value64 === "bigint") return BigInt.asUintN(64, item.value64);
    if (typeof item.value === "bigint") return BigInt.asUintN(64, item.value);
    const num = Number(item.value ?? 0);
    return BigInt(Math.trunc(num)) & 0xffffffffffffffffn;
}

let cachedBinding = null;

function createXrDapNative(libraryPath = resolveXrDapLibraryPath(), loadDep = loadKoffi) {
    if (!libraryPath) {
        return {
            available: false,
            reason: `xrdap-ffi binary not found for ${process.platform}-${process.arch}`
        };
    }
    try {
        return bindXrDapNative(libraryPath, loadDep());
    } catch (error) {
        return { available: false, reason: error.message || String(error) };
    }
}

const KOFFI_TYPES_SYMBOL = Symbol.for("emberprobe.xrdapKoffiTypes");

function resolveXrDapTypes(koffi) {
    if (koffi[KOFFI_TYPES_SYMBOL]) return koffi[KOFFI_TYPES_SYMBOL];
    const types = {
        XrProbePtr: koffi.pointer("XrProbe", koffi.opaque()),
        XrVendorInfo: koffi.struct("XrVendorInfo", {
            version: "uint8",
            max_depth: "uint8",
            max_items: "uint16",
            features: "uint32",
            ring_bytes: "uint32",
            packet_size: "uint32",
            probe_time_us: "uint64"
        }),
        XrReadItem: koffi.struct("XrReadItem", {
            ap: "uint8",
            size: "uint8",
            id: "uint16",
            addr: "uint32"
        }),
        XrWriteItem: koffi.struct("XrWriteItem", {
            ap: "uint8",
            size: "uint8",
            id: "uint16",
            addr: "uint32",
            value: "uint64"
        }),
        XrSubItem: koffi.struct("XrSubItem", {
            ap: "uint8",
            size: "uint8",
            id: "uint16",
            addr: "uint32",
            div: "uint16",
            phase: "uint16",
            has_phase: "int32"
        }),
        XrPollMeta: koffi.struct("XrPollMeta", {
            abi_version: "uint32",
            item_count: "uint32",
            frame_stride: "uint32",
            written_frames: "uint32",
            pending_frames: "uint32",
            remaining_bytes: "uint32",
            dropped: "uint32",
            skipped: "uint32",
            missing: "uint64",
            failed_values: "uint64",
            ring_bytes: "uint32",
            suggested_wait_ms: "uint32",
            clock_offset_us: "int64",
            clock_err_us: "int64",
            sampling_on_probe: "uint8",
            clock_valid: "uint8",
            reserved: koffi.array("uint8", 6)
        })
    };
    koffi[KOFFI_TYPES_SYMBOL] = types;
    return types;
}

function bindXrDapNative(libraryPath, koffi) {
    const lib = koffi.load(libraryPath);
    const { XrProbePtr, XrVendorInfo, XrReadItem, XrWriteItem, XrSubItem, XrPollMeta } = resolveXrDapTypes(koffi);

    const fnDiscover = lib.func("xrdap_discover_json", "int32", [
        "uint8",
        "uint32",
        koffi.out(koffi.pointer("void *")),
        "void *",
        "size_t"
    ]);
    const fnFreeString = lib.func("xrdap_free_string", "void", ["void *"]);
    const fnOpen = lib.func("xrdap_open", "int32", [
        "string",
        "uint32",
        koffi.out(koffi.pointer(XrProbePtr)),
        "void *",
        "size_t"
    ]);
    const fnClose = lib.func("xrdap_close", "void", [XrProbePtr]);
    const fnConnectSwd = lib.func("xrdap_connect_swd", "int32", [
        XrProbePtr,
        "uint32",
        koffi.out("uint32 *"),
        "void *",
        "size_t"
    ]);
    const fnInfo = lib.func("xrdap_info", "int32", [
        XrProbePtr,
        koffi.out(koffi.pointer(XrVendorInfo)),
        "void *",
        "size_t"
    ]);
    const fnReadStatic = lib.func("xrdap_read_static", "int32", [
        XrProbePtr,
        koffi.pointer(XrReadItem),
        "uint32",
        koffi.out("uint64 *"),
        koffi.out("uint8 *"),
        "void *",
        "size_t"
    ]);
    const fnWriteStatic = lib.func("xrdap_write_static", "int32", [
        XrProbePtr,
        koffi.pointer(XrWriteItem),
        "uint32",
        koffi.out("uint8 *"),
        "void *",
        "size_t"
    ]);
    const fnSubStart = lib.func("xrdap_sub_start", "int32", [
        XrProbePtr,
        "uint32",
        "uint8",
        koffi.pointer(XrSubItem),
        "uint32",
        "void *",
        "size_t"
    ]);
    const fnSubPoll = lib.func("xrdap_sub_poll", "int32", [
        XrProbePtr,
        "void *",
        "uint32",
        koffi.out(koffi.pointer(XrPollMeta)),
        "void *",
        "size_t"
    ]);
    const fnSubStop = lib.func("xrdap_sub_stop", "int32", [XrProbePtr, "void *", "size_t"]);

    return {
        available: true,
        libraryPath,
        async discover(askSerial = false, timeoutMs = 1500) {
            const outJson = [null];
            const errBuf = Buffer.alloc(ERR_BUFFER_BYTES);
            const rc = await callAsync(fnDiscover, askSerial ? 1 : 0, timeoutMs >>> 0, outJson, errBuf, errBuf.length);
            if (rc !== 0) throw makeNativeError(rc, errBuf, "xrdap_discover_json failed");
            const ptr = outJson[0];
            if (!ptr) return [];
            try {
                const text = koffi.decode(ptr, "char", -1);
                return JSON.parse(text);
            } finally {
                fnFreeString(ptr);
            }
        },
        async open(spec = "", timeoutMs = 2000) {
            const outProbe = [null];
            const errBuf = Buffer.alloc(ERR_BUFFER_BYTES);
            const rc = await callAsync(fnOpen, spec || null, timeoutMs >>> 0, outProbe, errBuf, errBuf.length);
            if (rc !== 0 || !outProbe[0]) throw makeNativeError(rc, errBuf, "xrdap_open failed");
            return outProbe[0];
        },
        async close(probe) {
            if (!probe) return;
            await callAsync(fnClose, probe);
        },
        async connectSwd(probe, clockHz = 4000000) {
            const outDpidr = [0];
            const errBuf = Buffer.alloc(ERR_BUFFER_BYTES);
            const rc = await callAsync(fnConnectSwd, probe, clockHz >>> 0, outDpidr, errBuf, errBuf.length);
            if (rc !== 0) throw makeNativeError(rc, errBuf, "xrdap_connect_swd failed");
            return outDpidr[0] >>> 0;
        },
        async info(probe) {
            const outInfo = [{}];
            const errBuf = Buffer.alloc(ERR_BUFFER_BYTES);
            const rc = await callAsync(fnInfo, probe, outInfo, errBuf, errBuf.length);
            if (rc !== 0) throw makeNativeError(rc, errBuf, "xrdap_info failed");
            const info = outInfo[0];
            return {
                version: info.version,
                maxDepth: info.max_depth,
                maxItems: info.max_items,
                features: info.features >>> 0,
                ringBytes: info.ring_bytes >>> 0,
                packetSize: info.packet_size >>> 0,
                probeTimeUs: info.probe_time_us
            };
        },
        async readStatic(probe, items) {
            const count = items.length;
            const values = new BigUint64Array(count);
            const statuses = Buffer.alloc(count);
            const errBuf = Buffer.alloc(ERR_BUFFER_BYTES);
            const cItems = items.map((item, idx) => ({
                ap: item.ap ?? 0,
                size: item.size,
                id: item.id ?? idx,
                addr: item.addr >>> 0
            }));
            const rc = await callAsync(fnReadStatic, probe, cItems, count, values, statuses, errBuf, errBuf.length);
            if (rc !== 0) throw makeNativeError(rc, errBuf, "xrdap_read_static failed");
            return cItems.map((item, i) => ({
                id: item.id,
                status: statuses[i],
                value: Number(values[i] & 0xffffffffn) >>> 0,
                value64: values[i],
                bytes: statuses[i] === 0 ? Buffer.from(new BigUint64Array([values[i]]).buffer, 0, item.size) : null
            }));
        },
        async writeStatic(probe, items) {
            const count = items.length;
            const statuses = Buffer.alloc(count);
            const errBuf = Buffer.alloc(ERR_BUFFER_BYTES);
            const cItems = items.map((item, idx) => ({
                ap: item.ap ?? 0,
                size: item.size,
                id: item.id ?? idx,
                addr: item.addr >>> 0,
                value: packWriteValue64(item)
            }));
            const rc = await callAsync(fnWriteStatic, probe, cItems, count, statuses, errBuf, errBuf.length);
            if (rc !== 0) throw makeNativeError(rc, errBuf, "xrdap_write_static failed");
            return cItems.map((item, i) => ({
                id: item.id,
                status: statuses[i]
            }));
        },
        async subStart(probe, periodUs, dropNewOnFull, items) {
            const errBuf = Buffer.alloc(ERR_BUFFER_BYTES);
            const cItems = items.map((item, idx) => ({
                ap: item.ap ?? 0,
                size: item.size,
                id: item.id ?? idx,
                addr: item.addr >>> 0,
                div: item.div ?? 1,
                phase: item.phase ?? 0,
                has_phase: item.hasPhase ? 1 : 0
            }));
            const rc = await callAsync(
                fnSubStart,
                probe,
                periodUs >>> 0,
                dropNewOnFull ? 1 : 0,
                cItems,
                cItems.length,
                errBuf,
                errBuf.length
            );
            if (rc !== 0) throw makeNativeError(rc, errBuf, "xrdap_sub_start failed");
        },
        async subPoll(probe, outBuf) {
            const metaOut = [{}];
            const errBuf = Buffer.alloc(ERR_BUFFER_BYTES);
            const rc = await callAsync(fnSubPoll, probe, outBuf, outBuf.length, metaOut, errBuf, errBuf.length);
            if (rc !== 0) throw makeNativeError(rc, errBuf, "xrdap_sub_poll failed");
            const m = metaOut[0];
            if (m.abi_version !== XRDAP_FFI_ABI_VERSION) {
                throw Object.assign(new Error(`Unexpected xrdap-ffi ABI version ${m.abi_version}`), {
                    code: "XRDAP_ABI_MISMATCH"
                });
            }
            return {
                itemCount: m.item_count,
                frameStride: m.frame_stride,
                writtenFrames: m.written_frames,
                pendingFrames: m.pending_frames,
                remainingBytes: m.remaining_bytes,
                dropped: m.dropped,
                skipped: m.skipped,
                missing: Number(m.missing),
                failedValues: Number(m.failed_values),
                ringBytes: m.ring_bytes,
                suggestedWaitMs: m.suggested_wait_ms,
                clockOffsetUs: Number(m.clock_offset_us),
                clockErrUs: Number(m.clock_err_us),
                samplingOnProbe: m.sampling_on_probe !== 0,
                clockValid: m.clock_valid !== 0
            };
        },
        async subStop(probe) {
            const errBuf = Buffer.alloc(ERR_BUFFER_BYTES);
            const rc = await callAsync(fnSubStop, probe, errBuf, errBuf.length);
            if (rc !== 0) throw makeNativeError(rc, errBuf, "xrdap_sub_stop failed");
        }
    };
}

function getXrDapNative() {
    if (!cachedBinding) cachedBinding = createXrDapNative();
    return cachedBinding;
}

module.exports = {
    XRDAP_FFI_ABI_VERSION,
    resolveXrDapLibraryPath,
    createXrDapNative,
    getXrDapNative,
    decodePackedFrames,
    parseVendorStatus
};
