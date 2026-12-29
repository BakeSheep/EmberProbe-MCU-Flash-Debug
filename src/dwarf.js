"use strict";

const {
    OP,
    invoke,
    packSymbolsBinary,
    decodeSessionSummaryBinary,
    decodeAllLayoutsBinary,
    currentMemoryByteLength
} = require("./elfWasm");
const { parseDwarfSession } = require("./dwarf/parser");
const { readULEB, readSLEB, debugSectionData } = require("./dwarf/binary");
const { encodingToWatchType, attachExpansionSymbols } = require("./dwarf/types");
const { parseElfSymbols, qualifySameNameSymbols } = require("./elfSymbols");

const LARGE_SESSION_RELEASE_BYTES = 32 * 1024 * 1024;

// Module-level parse cache: one Buffer object is parsed once in WASM linear memory, and the variable type and
// composite layout views share the result without keeping unbounded WASM sessions alive across unrelated buffers.
const _parseCache = new WeakMap();
let _activeSessionEntry = null;

function releaseSession(entry) {
    if (!entry?.handle) return;
    entry.handle.close();
    entry.handle = null;
    if (_activeSessionEntry === entry) _activeSessionEntry = null;
}

function _openEntry(buf, options = {}) {
    let symbols = [];
    try {
        symbols = parseElfSymbols(buf).symbols;
    } catch (error) {
        if (error.code === "ELF_SYMBOL_BUDGET_EXCEEDED" || error.wasmOom || error.wasmTrapped) throw error;
        // Synthetic or stripped DWARF can still be inspected without a symbol table.
    }
    const hasSameName = symbols.some((symbol) => !!symbol.elfName);
    const { response, handle, companions } = parseDwarfSession(buf, {
        ...options,
        includeGraph: false,
        includeVariables: hasSameName,
        compactVariables: hasSameName
    });
    try {
        if (hasSameName) {
            symbols = qualifySameNameSymbols(symbols, response.variables);
        }
        const summary = decodeSessionSummaryBinary(
            invoke(
                OP.SESSION_BIND_SUMMARIZE,
                {
                    sessionId: handle.sessionId,
                    initResolvers: false
                },
                packSymbolsBinary(symbols)
            )
        );
        return {
            handle,
            symbols,
            types: new Map(summary.types),
            displayNames: new Map(summary.displayNames),
            layouts: null,
            layoutDiagnostics: null,
            runtimeLayouts: null,
            runtimeDiagnostics: null,
            diagnostics: response.diagnostics || [],
            companions
        };
    } catch (error) {
        handle.close();
        throw error;
    }
}

function _parseDwarfCached(buffer, options = {}, needSession = false) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    // Test budgets and split-DWARF file paths change the result, so such parses never enter or read the shared cache.
    const cacheable = !options.filePath && !options.budgets;
    let entry = cacheable ? _parseCache.get(buf) : undefined;
    if (entry === undefined || (needSession && !entry.handle)) {
        if (_activeSessionEntry && _activeSessionEntry !== entry) releaseSession(_activeSessionEntry);
        const reopened = _openEntry(buf, options);
        if (entry) {
            entry.handle = reopened.handle;
            entry.symbols = reopened.symbols;
            entry.types = reopened.types;
            entry.displayNames = reopened.displayNames;
            entry.diagnostics = reopened.diagnostics;
            entry.companions = reopened.companions;
        } else {
            entry = reopened;
        }
        if (cacheable) {
            _parseCache.set(buf, entry);
            _activeSessionEntry = entry;
        }
    }
    return entry;
}

function parseDwarfVariableTypes(buffer) {
    try {
        const entry = _parseDwarfCached(buffer, {}, false);
        const result = entry ? new Map(entry.types) : new Map();
        if (entry?.handle && currentMemoryByteLength() > LARGE_SESSION_RELEASE_BYTES) {
            releaseSession(entry);
        }
        return result;
    } catch {
        return new Map();
    }
}

function parseCompositeLayout(buffer) {
    try {
        const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
        const cached = _parseCache.get(buf);
        if (cached?.layouts) return new Map(cached.layouts);
        const entry = _parseDwarfCached(buf, {}, true);
        if (!entry) return new Map();
        try {
            const resp = decodeAllLayoutsBinary(
                invoke(OP.SESSION_ALL_LAYOUTS, {
                    sessionId: entry.handle.sessionId,
                    includeRuntime: false
                }),
                attachExpansionSymbols
            );
            entry.layouts = resp.layouts;
            entry.layoutDiagnostics = resp.diagnostics;
            return new Map(resp.layouts);
        } finally {
            releaseSession(entry);
        }
    } catch {
        return new Map();
    }
}

function parseDwarf(buffer, options = {}) {
    try {
        const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
        const wantRuntime = !!options.runtime;
        const cacheable = !options.filePath && !options.budgets;
        const cached = cacheable ? _parseCache.get(buf) : undefined;
        if (cached && (wantRuntime ? cached.runtimeLayouts : cached.layouts)) {
            const layouts = wantRuntime ? cached.runtimeLayouts : cached.layouts;
            const extraDiags = wantRuntime ? cached.runtimeDiagnostics : cached.layoutDiagnostics;
            return {
                types: new Map(cached.types),
                layouts: new Map(layouts),
                displayNames: new Map(cached.displayNames),
                symbols: cached.symbols,
                diagnostics: [...cached.diagnostics, ...(extraDiags || [])],
                companions: cached.companions
            };
        }
        const entry = _parseDwarfCached(buf, options, true);
        const types = new Map(entry.types);
        const displayNames = new Map(entry.displayNames);
        try {
            const resp = decodeAllLayoutsBinary(
                invoke(OP.SESSION_ALL_LAYOUTS, {
                    sessionId: entry.handle.sessionId,
                    includeRuntime: wantRuntime
                }),
                attachExpansionSymbols
            );
            if (wantRuntime) {
                entry.runtimeLayouts = resp.layouts;
                entry.runtimeDiagnostics = resp.diagnostics;
            } else {
                entry.layouts = resp.layouts;
                entry.layoutDiagnostics = resp.diagnostics;
            }
            const diagnostics = [...entry.diagnostics, ...resp.diagnostics];
            return {
                types,
                layouts: new Map(resp.layouts),
                displayNames,
                symbols: entry.symbols,
                diagnostics,
                companions: entry.companions
            };
        } catch (error) {
            return {
                types,
                layouts: new Map(),
                displayNames,
                diagnostics: [
                    ...entry.diagnostics,
                    {
                        code: error.code || "DWARF_PARSE_FAILED",
                        stage: "layouts",
                        message: error.message
                    }
                ]
            };
        } finally {
            releaseSession(entry);
        }
    } catch (e) {
        return {
            types: new Map(),
            layouts: new Map(),
            displayNames: new Map(),
            diagnostics: [
                {
                    code: ["DWARF_BUDGET_EXCEEDED", "ELF_SYMBOL_BUDGET_EXCEEDED"].includes(e.code)
                        ? e.code
                        : "DWARF_PARSE_FAILED",
                    stage: "parse",
                    message: e.message || String(e)
                }
            ]
        };
    }
}

module.exports = {
    parseDwarf,
    parseDwarfVariableTypes,
    parseCompositeLayout,
    encodingToWatchType,
    readULEB,
    readSLEB,
    _debugSectionData: debugSectionData
};
