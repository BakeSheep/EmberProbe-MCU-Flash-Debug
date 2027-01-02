"use strict";

const fs = require("fs");
const path = require("path");

const { isMainThread } = require("worker_threads");
const SYMBOL_TIMEOUT_MS = 10000;
const IDLE_RELEASE_BYTES = 32 * 1024 * 1024;
const WASM_OOM_THRESHOLD_BYTES = 384 * 1024 * 1024;
const WASM_FILENAME = "emberprobe_elf_wasm.wasm";

const STATUS_OK_JSON = 0;
const STATUS_OK_BYTES = 1;
const STATUS_ERR_JSON = 2;

const OP = Object.freeze({
    ELF_HEADER: 1,
    ELF_SECTIONS_RAW: 2,
    ELF_SYMBOLS: 3,
    ELF_SECTIONS: 4,
    HEX_RANGES: 5,
    ELF_LOAD_TABLES: 6,
    BUILD_SEGMENT_ELF: 7,
    DEMANGLE_VTABLE: 8,
    DEMANGLE_SYMBOL: 9,
    DEBUG_SECTION_DATA: 10,
    PARSE_ABBREV: 11,
    SESSION_OPEN: 20,
    SESSION_BIND_SUMMARIZE: 21,
    SESSION_LAYOUT: 22,
    SESSION_EXPAND_TYPE: 23,
    SESSION_ALL_LAYOUTS: 24,
    SESSION_CLOSE: 25,
    GRAPH_VARIABLE_TYPES: 30,
    GRAPH_COMPOSITE_LAYOUTS: 31,
    GRAPH_SESSION_OPEN: 32,
    GRAPH_TYPE_COMPARE: 33
});

let cachedInstance = null;
const activeSessions = new Set();

function resolveWasmPath() {
    const candidates = [
        path.resolve(__dirname, "..", "resources", "elf-wasm", WASM_FILENAME),
        path.resolve(__dirname, "..", "..", "resources", "elf-wasm", WASM_FILENAME)
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }
    throw new Error(`ELF WASM binary not found: ${candidates[0]}`);
}

function getInstance() {
    if (cachedInstance) return cachedInstance;
    const wasmBytes = fs.readFileSync(resolveWasmPath());
    const mod = new WebAssembly.Module(wasmBytes);
    const instance = new WebAssembly.Instance(mod, {});
    const exports = /** @type {any} */ (instance.exports);
    activeSessions.clear();
    cachedInstance = {
        identity: Symbol(),
        memory: /** @type {WebAssembly.Memory} */ (exports.memory),
        alloc: /** @type {(len: number) => number} */ (exports.ep_alloc),
        dealloc: /** @type {(ptr: number, len: number) => void} */ (exports.ep_dealloc),
        invoke: /** @type {(op: number, rp: number, rl: number, bp: number, bl: number) => number} */ (
            exports.ep_invoke
        ),
        resultPtr: /** @type {() => number} */ (exports.ep_result_ptr),
        resultLen: /** @type {() => number} */ (exports.ep_result_len),
        resultClear: /** @type {() => void} */ (exports.ep_result_clear)
    };
    return cachedInstance;
}

function maybeReleaseIdleInstance() {
    if (
        isMainThread &&
        activeSessions.size === 0 &&
        cachedInstance &&
        cachedInstance.memory.buffer.byteLength > IDLE_RELEASE_BYTES
    ) {
        cachedInstance = null;
    }
}

/** @param {Uint8Array | Buffer | null | undefined} data */
function copyIntoWasm(wasm, data) {
    if (!data || !data.length) return { ptr: 0, len: 0 };
    const ptr = wasm.alloc(data.length) >>> 0;
    if (!ptr) {
        throw Object.assign(new Error("DWARF parser memory budget exceeded"), {
            code: "DWARF_BUDGET_EXCEEDED",
            wasmOom: true,
            wasmMemoryBytes: wasm.memory.buffer.byteLength
        });
    }
    new Uint8Array(wasm.memory.buffer, ptr, data.length).set(data);
    return { ptr, len: data.length };
}

function mainThreadTimeoutMs(op) {
    if (!isMainThread) return 0;
    if (op === OP.ELF_SYMBOLS || op === OP.HEX_RANGES) return SYMBOL_TIMEOUT_MS;
    return 0;
}

/**
 * Invokes a Rust WASM operation synchronously.
 * @param {number} op
 * @param {any} [request]
 * @param {Uint8Array | Buffer | null} [binary]
 */
function invoke(op, request = null, binary = null) {
    const wasm = getInstance();
    const reqBuf = request === null || request === undefined ? null : Buffer.from(JSON.stringify(request), "utf8");
    let reqSlot = { ptr: 0, len: 0 };
    let binSlot = { ptr: 0, len: 0 };
    let trapped = false;
    try {
        reqSlot = copyIntoWasm(wasm, reqBuf);
        binSlot = copyIntoWasm(wasm, binary);
        const call = () => wasm.invoke(op, reqSlot.ptr, reqSlot.len, binSlot.ptr, binSlot.len) >>> 0;
        // Standalone synchronous readers have no parent Worker watchdog. V8 can interrupt
        // the call from outside the event loop. The fixed script never evaluates ELF data.
        const timeoutMs = mainThreadTimeoutMs(op);
        const status =
            timeoutMs > 0 ? require("vm").runInNewContext("call()", { call }, { timeout: timeoutMs }) : call();
        const outLen = wasm.resultLen() >>> 0;
        const outPtr = wasm.resultPtr() >>> 0;
        const copy = outLen > 0 ? Buffer.from(new Uint8Array(wasm.memory.buffer, outPtr, outLen)) : Buffer.alloc(0);
        wasm.resultClear();
        if (status === STATUS_OK_JSON) {
            const parsed = JSON.parse(copy.toString("utf8"));
            if (op === OP.SESSION_OPEN && parsed && !parsed.needsCompanions && parsed.sessionId) {
                activeSessions.add(parsed.sessionId);
            } else if (op === OP.GRAPH_SESSION_OPEN && typeof parsed === "number" && parsed > 0) {
                activeSessions.add(parsed);
            } else if (op === OP.SESSION_CLOSE) {
                activeSessions.delete(request.sessionId);
            }
            return parsed;
        }
        if (status === STATUS_OK_BYTES) {
            return copy;
        }
        if (status === STATUS_ERR_JSON) {
            const payload = JSON.parse(copy.toString("utf8"));
            const err = new Error(payload.message || "WASM operation failed");
            if (payload.code) /** @type {any} */ (err).code = payload.code;
            throw err;
        }
        throw new Error(`Unexpected WASM status: ${status}`);
    } catch (error) {
        const timedOut = error.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
        const isRuntimeTrap = error instanceof WebAssembly.RuntimeError;
        const memBytes = wasm.memory.buffer.byteLength;
        if (timedOut || isRuntimeTrap) {
            trapped = true;
            if (cachedInstance === wasm) {
                cachedInstance = null;
                activeSessions.clear();
            }
        }
        if (timedOut) {
            if (op === OP.HEX_RANGES) {
                throw Object.assign(new Error("HEX processing budget exceeded"), {
                    code: "HEX_BUDGET_EXCEEDED",
                    wasmTrapped: true,
                    wasmMemoryBytes: memBytes
                });
            }
            throw Object.assign(new Error("ELF symbol processing budget exceeded"), {
                code: "ELF_SYMBOL_BUDGET_EXCEEDED",
                wasmTrapped: true,
                wasmMemoryBytes: memBytes
            });
        }
        if (isRuntimeTrap) {
            // Rust allocation aborts can surface as "unreachable". A high-water mark
            // alone says nothing about a specific trap such as an out-of-bounds access.
            const message = String(error.message || "");
            const isOom =
                (memBytes >= WASM_OOM_THRESHOLD_BYTES && /\bunreachable\b/i.test(message)) ||
                /out of memory|memory allocation|cannot allocate|allocation failed/i.test(message);
            if (isOom) {
                throw Object.assign(new Error("DWARF parser memory budget exceeded"), {
                    code: "DWARF_BUDGET_EXCEEDED",
                    wasmOom: true,
                    wasmTrapped: true,
                    wasmMemoryBytes: memBytes,
                    cause: error
                });
            }
            /** @type {any} */ (error).wasmTrapped = true;
            /** @type {any} */ (error).wasmMemoryBytes = memBytes;
        }
        throw error;
    } finally {
        if (!trapped) {
            try {
                wasm.resultClear();
            } catch {
                // Ignore clear failure if instance became unusable.
            }
            if (binSlot.len) wasm.dealloc(binSlot.ptr, binSlot.len);
            if (reqSlot.len) wasm.dealloc(reqSlot.ptr, reqSlot.len);
            // Successful opens are already tracked. Failed opens have no handle to close later.
            maybeReleaseIdleInstance();
        }
    }
}

const sessionRegistry = new FinalizationRegistry((held) => {
    try {
        if (cachedInstance?.identity === held.identity) {
            invoke(OP.SESSION_CLOSE, { sessionId: held.sessionId });
        }
    } catch {
        // Ignore teardown failures during GC.
    }
});

function trackSession(sessionId) {
    // Session IDs start at one again after a trap. Bind handles to the instance
    // without keeping its entire linear memory alive while waiting for GC.
    const identity = getInstance().identity;
    const token = { sessionId };
    let closed = false;
    const handle = {
        get sessionId() {
            if (closed || cachedInstance?.identity !== identity)
                throw Object.assign(new Error("Unknown DWARF session"), { code: "INVALID_SESSION" });
            return sessionId;
        },
        close() {
            if (closed) return;
            closed = true;
            sessionRegistry.unregister(token);
            if (cachedInstance?.identity === identity) {
                invoke(OP.SESSION_CLOSE, { sessionId });
            }
        }
    };
    sessionRegistry.register(handle, { identity, sessionId }, token);
    return handle;
}

/**
 * Packs `[u32 elfLen][elf][u32 compCount]([u32 parentUnitId][u32 pathLen][path][u32 dataLen][data])*`.
 * @param {Buffer} elfBuffer
 * @param {Array<{ parentUnitId: number, path: string, buffer: Buffer }>} [companions]
 */
function packElfAndCompanions(elfBuffer, companions = []) {
    const parts = [];
    const header = Buffer.alloc(4);
    header.writeUInt32LE(elfBuffer.length, 0);
    parts.push(header, elfBuffer);
    if (companions.length) {
        const countBuf = Buffer.alloc(4);
        countBuf.writeUInt32LE(companions.length, 0);
        parts.push(countBuf);
        for (const comp of companions) {
            const pathBuf = Buffer.from(comp.path, "utf8");
            const meta = Buffer.alloc(8);
            meta.writeUInt32LE(comp.parentUnitId >>> 0, 0);
            meta.writeUInt32LE(pathBuf.length >>> 0, 4);
            const dataLen = Buffer.alloc(4);
            dataLen.writeUInt32LE(comp.buffer.length >>> 0, 0);
            parts.push(meta, pathBuf, dataLen, comp.buffer);
        }
    }
    return Buffer.concat(parts);
}

function memoryByteLength() {
    return getInstance().memory.buffer.byteLength;
}

function currentMemoryByteLength() {
    return cachedInstance ? cachedInstance.memory.buffer.byteLength : 0;
}

/**
 * Reads `count` length-prefixed UTF-8 strings (`[u32 len][utf8]`) starting at `start`.
 * @param {Buffer} buf
 * @param {number} start
 * @param {number} count
 */
function readLenStrings(buf, start, count) {
    const out = new Array(count);
    let cursor = start;
    for (let i = 0; i < count; i++) {
        const len = buf.readUInt32LE(cursor);
        cursor += 4;
        out[i] = len > 0 ? buf.toString("utf8", cursor, cursor + len) : "";
        cursor += len;
    }
    return out;
}

/**
 * Packs `SymbolRef[]` into compact binary:
 * `[u32 count][count * (u32 addrLo, u32 addrHi, u32 size, u32 hasElf)][length-prefixed utf8 strings]`.
 * @param {Array<{ name?: string, address?: number, size?: number, elfName?: string }> | null | undefined} symbols
 */
function packSymbolsBinary(symbols) {
    const list = Array.isArray(symbols) ? symbols : [];
    const count = list.length;
    if (!count) return null;
    const encoded = [];
    let poolBytes = 0;
    for (let i = 0; i < count; i++) {
        const s = list[i];
        const nameBuf = Buffer.from(String(s.name || ""), "utf8");
        encoded.push(nameBuf);
        poolBytes += 4 + nameBuf.length;
        if (s.elfName) {
            const elfBuf = Buffer.from(String(s.elfName), "utf8");
            encoded.push(elfBuf);
            poolBytes += 4 + elfBuf.length;
        }
    }
    const out = Buffer.allocUnsafe(4 + count * 16 + poolBytes);
    out.writeUInt32LE(count >>> 0, 0);
    let off = 4;
    for (let i = 0; i < count; i++) {
        const s = list[i];
        const addr = Number(s.address) || 0;
        const addrLo = addr >>> 0;
        const addrHi = Math.floor(addr / 0x100000000) >>> 0;
        const size = (Number(s.size) || 0) >>> 0;
        out.writeUInt32LE(addrLo, off);
        out.writeUInt32LE(addrHi, off + 4);
        out.writeUInt32LE(size, off + 8);
        out.writeUInt32LE(s.elfName ? 1 : 0, off + 12);
        off += 16;
    }
    for (let i = 0; i < encoded.length; i++) {
        const chunk = encoded[i];
        out.writeUInt32LE(chunk.length >>> 0, off);
        off += 4;
        chunk.copy(out, off);
        off += chunk.length;
    }
    return out;
}

/**
 * Decodes compact binary output of `OP.ELF_SYMBOLS`.
 * @param {Buffer} buf
 */
function decodeElfSymbolsBinary(buf) {
    const symCount = buf.readUInt32LE(0);
    const funcCount = buf.readUInt32LE(4);
    const objCount = buf.readUInt32LE(8);
    const warnCount = buf.readUInt32LE(12);
    const symOff = 16;
    const funcOff = symOff + symCount * 12;
    const poolStart = funcOff + funcCount * 8;
    const totalStrings = symCount + funcCount + objCount + warnCount;
    const strings = readLenStrings(buf, poolStart, totalStrings);

    const objBase = symCount + funcCount;
    const warnBase = objBase + objCount;

    const symbols = new Array(symCount);
    for (let i = 0, p = symOff; i < symCount; i++, p += 12) {
        const objIdx = buf.readUInt32LE(p + 8);
        const rec = {
            name: strings[i],
            address: buf.readUInt32LE(p),
            size: buf.readUInt32LE(p + 4)
        };
        if (objIdx !== 0xffffffff) rec.objectFile = strings[objBase + objIdx];
        symbols[i] = rec;
    }

    const functions = new Array(funcCount);
    for (let i = 0, p = funcOff; i < funcCount; i++, p += 8) {
        functions[i] = {
            name: strings[symCount + i],
            address: buf.readUInt32LE(p),
            size: buf.readUInt32LE(p + 4)
        };
    }

    const warnings = new Array(warnCount);
    for (let i = 0; i < warnCount; i++) warnings[i] = strings[warnBase + i];

    return { symbols, functions, warnings };
}

/**
 * Decodes compact binary output of `OP.SESSION_BIND_SUMMARIZE`.
 * @param {Buffer} buf
 */
function decodeSessionSummaryBinary(buf) {
    const typesJsonLen = buf.readUInt32LE(0);
    const typesCount = buf.readUInt32LE(4);
    const displayCount = buf.readUInt32LE(8);
    const jsonStart = 12;
    const idxStart = jsonStart + typesJsonLen;
    const poolStart = idxStart + typesCount * 4;
    const uniqueTypes = JSON.parse(buf.toString("utf8", jsonStart, idxStart));
    const totalStrings = typesCount + displayCount * 2;
    const strings = readLenStrings(buf, poolStart, totalStrings);

    const types = new Array(typesCount);
    for (let i = 0, p = idxStart; i < typesCount; i++, p += 4) {
        const entry = uniqueTypes[buf.readUInt32LE(p)];
        types[i] = [strings[i], entry ? { ...entry } : entry];
    }

    const dispKeyBase = typesCount;
    const dispValBase = typesCount + displayCount;
    const displayNames = new Array(displayCount);
    for (let i = 0; i < displayCount; i++) {
        const key = strings[dispKeyBase + i];
        const val = strings[dispValBase + i];
        displayNames[i] = [key, val || key];
    }

    return { types, displayNames };
}

// Runtime graphs are read-only type metadata. Freeze once on the first
// shared binding, while keeping variable-specific static layout nodes mutable.
function shareRuntimeGraph(value) {
    if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
    for (const child of Object.values(value)) shareRuntimeGraph(child);
    return Object.freeze(value);
}

function cloneWithSymbols(value) {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(cloneWithSymbols);
    const copy = {};
    for (const key of Object.keys(value)) {
        copy[key] = key === "runtimeLayout" ? shareRuntimeGraph(value[key]) : cloneWithSymbols(value[key]);
    }
    for (const sym of Object.getOwnPropertySymbols(value)) {
        Object.defineProperty(copy, sym, { value: value[sym] });
    }
    return copy;
}

/**
 * Decodes compact binary output of `OP.SESSION_ALL_LAYOUTS`, running `transformLayout`
 * once per deduplicated `CompositeLayout` and cloning only when shared across variables.
 * @param {Buffer} buf
 * @param {(layout: any) => any} [transformLayout]
 */
function decodeAllLayoutsBinary(buf, transformLayout) {
    const metaJsonLen = buf.readUInt32LE(0);
    const bindingCount = buf.readUInt32LE(4);
    const jsonStart = 8;
    const idxStart = jsonStart + metaJsonLen;
    const poolStart = idxStart + bindingCount * 4;
    const meta = JSON.parse(buf.toString("utf8", jsonStart, idxStart));
    const uniqueLayouts = meta.layouts || [];
    if (typeof transformLayout === "function") {
        for (let i = 0; i < uniqueLayouts.length; i++) {
            uniqueLayouts[i] = transformLayout(uniqueLayouts[i]);
        }
    }
    const names = readLenStrings(buf, poolStart, bindingCount);
    const claimed = new Uint8Array(uniqueLayouts.length);
    const layouts = new Map();
    for (let i = 0, p = idxStart; i < bindingCount; i++, p += 4) {
        const idx = buf.readUInt32LE(p);
        const layout = claimed[idx] ? cloneWithSymbols(uniqueLayouts[idx]) : uniqueLayouts[idx];
        claimed[idx] = 1;
        layouts.set(names[i], layout);
    }
    return { layouts, diagnostics: meta.diagnostics || [] };
}

module.exports = {
    SYMBOL_TIMEOUT_MS,
    OP,
    invoke,
    trackSession,
    packElfAndCompanions,
    packSymbolsBinary,
    decodeElfSymbolsBinary,
    decodeSessionSummaryBinary,
    decodeAllLayoutsBinary,
    memoryByteLength,
    currentMemoryByteLength,
    resolveWasmPath
};
