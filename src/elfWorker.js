"use strict";
const { fileStamp } = require("./fileStamp");

const fs = require("fs");
const crypto = require("crypto");
const { parentPort, workerData, isMainThread } = require("worker_threads");
const { parseElfSymbols, parseElfSections, refineSameNameSymbols } = require("./elfSymbols");
const { OP, invoke, packSymbolsBinary, decodeSessionSummaryBinary, memoryByteLength } = require("./elfWasm");
const { parseDwarfSession } = require("./dwarf/parser");
const { attachExpansionSymbols } = require("./dwarf/types");
const { createLayoutExpansion } = require("./dwarf/layoutExpansion");
const { validateLayoutExpansionRequest } = require("./validation");

const MAX_LAYOUT_BYTES = 4 * 1024 * 1024;
const MAX_ELF_BYTES = 64 * 1024 * 1024;
const CHUNK_SIZE = 1000;

async function sendChunks(port, kind, entries, acks) {
    for (let offset = 0; offset < entries.length; offset += CHUNK_SIZE) {
        await new Promise((resolve) => {
            acks.set(kind, resolve);
            port.postMessage({ type: kind, entries: entries.slice(offset, offset + CHUNK_SIZE) });
        });
    }
    port.postMessage({ type: `${kind}Done` });
}

async function run(port, filePath, generation = 0) {
    let expansion;
    let sessionHandle;
    let symbolNames;
    const acks = new Map();
    port.on("message", (message) => {
        if (message?.type === "ack") {
            acks.get(message.kind)?.();
            acks.delete(message.kind);
            return;
        }
        if (!["layout", "expandLayout"].includes(message?.type) || !Number.isSafeInteger(message.id) || message.id <= 0)
            return;
        const replyType = message.type === "layout" ? "layoutResult" : "layoutExpansionResult";
        try {
            if (message.type === "expandLayout") {
                validateLayoutExpansionRequest(message.handle, message.generation);
                if (message.generation !== generation)
                    throw Object.assign(new Error("ELF layout generation changed"), { code: "STALE_LAYOUT_HANDLE" });
                if (!expansion)
                    throw Object.assign(new Error("ELF layouts are still loading"), { code: "ELF_LOADING" });
                const layout = expansion.expand(message.handle);
                if (layout && Buffer.byteLength(JSON.stringify(layout)) > MAX_LAYOUT_BYTES)
                    throw Object.assign(new Error("DWARF layout response budget exceeded"), {
                        code: "DWARF_BUDGET_EXCEEDED"
                    });
                port.postMessage({ type: replyType, id: message.id, layout });
                return;
            }
            if (!sessionHandle || !symbolNames.has(message.name)) {
                port.postMessage({ type: "layoutResult", id: message.id, name: message.name, layout: null });
                return;
            }
            const resp = invoke(OP.SESSION_LAYOUT, {
                sessionId: sessionHandle.sessionId,
                name: message.name,
                includeComposite: true,
                includeRuntime: true
            });
            let layout = attachExpansionSymbols(resp.layout);
            const diagnostics = resp.diagnostics || [];
            if (resp.runtimeLayout) {
                layout = {
                    ...(layout || { kind: "class", byteSize: 4, members: [] }),
                    runtimeLayout: resp.runtimeLayout,
                    ...(resp.runtimeLayout.truncated ? { truncated: true } : {})
                };
            }
            layout = expansion.annotate(layout);
            if (layout && Buffer.byteLength(JSON.stringify(layout)) > MAX_LAYOUT_BYTES) {
                throw Object.assign(new Error("DWARF layout response budget exceeded"), {
                    code: "DWARF_BUDGET_EXCEEDED"
                });
            }
            port.postMessage({ type: "layoutResult", id: message.id, name: message.name, layout, diagnostics });
        } catch (error) {
            const trapped = !!error.wasmTrapped;
            const errPayload = { code: error.code || "DWARF_PARSE_FAILED", message: error.message };
            port.postMessage({
                type: replyType,
                id: message.id,
                name: message.type === "layout" ? message.name : undefined,
                error: errPayload,
                ...(error.wasmOom ? { wasmOom: true } : {}),
                ...(trapped ? { trapped: true } : {})
            });
            if (trapped) {
                sessionHandle = null;
                expansion = null;
                port.postMessage({
                    type: "dwarfTrapped",
                    diagnostic: { code: errPayload.code, stage: "layouts", message: errPayload.message }
                });
            }
        }
    });
    try {
        const before = fs.statSync(filePath);
        if (before.size > MAX_ELF_BYTES) {
            throw Object.assign(new Error("ELF exceeds the 64 MiB limit"), { code: "ELF_TOO_LARGE" });
        }
        const buffer = fs.readFileSync(filePath);
        const after = fs.statSync(filePath);
        if (fileStamp(after) !== fileStamp(before) || (workerData?.stamp && workerData.stamp !== fileStamp(before))) {
            throw Object.assign(new Error("ELF changed while it was being read"), { code: "ELF_READ_FAILED" });
        }
        const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
        const result = parseElfSymbols(buffer);
        symbolNames = new Set(result.symbols.map((symbol) => symbol.name));
        port.postMessage({
            type: "metadata",
            elf: {
                path: filePath,
                mtimeMs: before.mtimeMs,
                size: before.size,
                sha256,
                machine: buffer.readUInt16LE(18),
                elfClass: buffer[4],
                encoding: buffer[5]
            },
            memory: parseElfSections(buffer),
            warnings: result.warnings,
            symbolCount: result.symbols.length
        });
        await sendChunks(port, "symbols", result.symbols, acks);
        await sendChunks(port, "functions", result.functions, acks);
        try {
            const hasSameName = result.symbols.some((symbol) => !!symbol.elfName);
            const { response, handle, companions } = parseDwarfSession(buffer, {
                filePath,
                includeGraph: false,
                includeVariables: hasSameName,
                compactVariables: hasSameName
            });
            try {
                // Same-named statics were published under STT_FILE identities so symbols never wait for
                // DWARF; refine them by DWARF source path before any type is keyed by name.
                if (hasSameName) {
                    const refined = refineSameNameSymbols(result.symbols, response.variables);
                    if (refined.identities.length) {
                        result.symbols = refined.symbols;
                        symbolNames = new Set(result.symbols.map((symbol) => symbol.name));
                        await sendChunks(port, "symbolIdentities", refined.identities, acks);
                    }
                }
                const summary = decodeSessionSummaryBinary(
                    invoke(
                        OP.SESSION_BIND_SUMMARIZE,
                        {
                            sessionId: handle.sessionId,
                            initResolvers: false,
                            functionNames: result.functions.map((fn) => fn.name)
                        },
                        packSymbolsBinary(result.symbols)
                    )
                );
                await sendChunks(port, "types", summary.types, acks);
                await sendChunks(port, "displayNames", summary.displayNames, acks);
                sessionHandle = handle;
            } catch (innerError) {
                if (sessionHandle !== handle) handle.close();
                throw innerError;
            }
            const resolveLayout = {
                expandType(typeRef) {
                    const layout = invoke(OP.SESSION_EXPAND_TYPE, {
                        sessionId: handle.sessionId,
                        typeRef
                    });
                    return attachExpansionSymbols(layout);
                }
            };
            expansion = createLayoutExpansion(resolveLayout);
            port.postMessage({
                type: "dwarfReady",
                diagnostics: response.diagnostics || [],
                companions,
                heapUsed: process.memoryUsage().heapUsed,
                wasmMemoryBytes: memoryByteLength()
            });
        } catch (error) {
            port.postMessage({
                type: "dwarfFailed",
                diagnostic: { code: error.code || "DWARF_PARSE_FAILED", stage: "parse", message: error.message }
            });
        }
    } catch (error) {
        port.postMessage({
            type: "failed",
            error: {
                code: ["ELF_TOO_LARGE", "ELF_SYMBOL_BUDGET_EXCEEDED", "DWARF_BUDGET_EXCEEDED"].includes(error.code)
                    ? error.code
                    : "ELF_READ_FAILED",
                message: error.message
            }
        });
    }
}

if (!isMainThread) run(parentPort, workerData.path, workerData.generation || 0);

module.exports = { run };
