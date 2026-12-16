"use strict";

const { OP, invoke, trackSession, decodeSessionSummaryBinary } = require("../elfWasm");
const { WASM_SESSION } = require("./parser");
const {
    DW_ATE_boolean,
    DW_ATE_float,
    DW_ATE_signed,
    DW_ATE_signed_char,
    DW_ATE_unsigned,
    DW_ATE_unsigned_char,
    DW_ATE_UTF
} = require("./constants");

const EXPANSION_TYPE_REF = Symbol("layoutExpansionType");

function encodingToWatchType(encoding, size) {
    if (encoding === DW_ATE_float) return size === 4 ? "f32" : size === 8 ? "f64" : "";
    if (encoding === DW_ATE_signed || encoding === DW_ATE_signed_char) {
        if (size === 1) return "i8";
        if (size === 2) return "i16";
        if (size === 4) return "i32";
        if (size === 8) return "i64";
        return "";
    }
    if (
        encoding === DW_ATE_unsigned ||
        encoding === DW_ATE_unsigned_char ||
        encoding === DW_ATE_boolean ||
        encoding === DW_ATE_UTF
    ) {
        if (size === 1) return "u8";
        if (size === 2) return "u16";
        if (size === 4) return "u32";
        if (size === 8) return "u64";
        return "";
    }
    return "";
}

function attachExpansionSymbols(layout) {
    if (!layout || typeof layout !== "object") return layout;
    if (Array.isArray(layout.members)) {
        for (const member of layout.members) {
            if (member.__expansionTypeRef !== undefined) {
                const ref = member.__expansionTypeRef;
                delete member.__expansionTypeRef;
                Object.defineProperty(member, EXPANSION_TYPE_REF, { value: ref });
            }
            if (member.compositeLayout) attachExpansionSymbols(member.compositeLayout);
        }
    }
    if (layout.elementType) {
        if (layout.elementType.__expansionTypeRef !== undefined) {
            const ref = layout.elementType.__expansionTypeRef;
            delete layout.elementType.__expansionTypeRef;
            Object.defineProperty(layout.elementType, EXPANSION_TYPE_REF, { value: ref });
        }
        if (layout.elementType.compositeLayout) attachExpansionSymbols(layout.elementType.compositeLayout);
    }
    return layout;
}

function compactSymbols(symbols) {
    return (symbols || []).map((symbol) => ({
        name: String(symbol.name || ""),
        address: Number(symbol.address) || 0,
        size: Number(symbol.size) || 0,
        ...(symbol.elfName ? { elfName: String(symbol.elfName) } : {})
    }));
}

function sanitizeDie(die, unitIds, units) {
    const rec = { tag: Number(die.tag) || 0 };
    if (die.unit !== undefined && die.unit !== null) {
        if (!unitIds.has(die.unit)) {
            const id = units.length;
            unitIds.set(die.unit, id);
            units.push({
                id,
                inputIndex: 0,
                sectionBase: 0,
                cuStart: 0,
                version: 4,
                offsetSize: 4,
                addrSize: Number(die.unit?.addrSize) || 4,
                isType: false
            });
        }
        rec.unitId = unitIds.get(die.unit);
    } else if (Number.isSafeInteger(die.unitId) && die.unitId >= 0) {
        rec.unitId = die.unitId;
    }
    for (const key of ["name", "linkageName", "qualifiedTypeName", "qualifiedName", "localTypeScope"]) {
        if (typeof die[key] === "string") rec[key] = die[key];
    }
    for (const key of [
        "typeRef",
        "abstractOriginRef",
        "specificationRef",
        "address",
        "addressIndex",
        "virtuality",
        "base"
    ]) {
        if (Number.isSafeInteger(die[key]) && die[key] >= 0) rec[key] = die[key];
    }
    if (Number.isSafeInteger(die.byteSize) && die.byteSize >= 0) rec.byteSize = die.byteSize;
    if (Number.isSafeInteger(die.encoding) && die.encoding >= 0) rec.encoding = die.encoding;
    for (const key of ["isArtificial", "isDecl", "enumClass", "memberLocationUnsupported", "cuLocalType"]) {
        if (die[key]) rec[key] = true;
    }
    if (typeof die.hasAddr === "boolean") rec.hasAddr = die.hasAddr;
    for (const key of ["memberOffset", "bitSize", "bitOffset", "dataBitOffset"]) {
        if (Number.isSafeInteger(die[key])) rec[key] = die[key];
    }
    if (Array.isArray(die.memberExpression)) rec.memberExpression = die.memberExpression;
    if (die.subrangeCount !== undefined) {
        rec.subrangeCount = Number.isSafeInteger(die.subrangeCount) ? die.subrangeCount : -1;
    }
    if (die.subrangeUpperBound !== undefined) {
        if (Number.isFinite(die.subrangeUpperBound)) rec.subrangeUpperBound = die.subrangeUpperBound;
        else rec.subrangeCount = -1;
    }
    if (Number.isSafeInteger(die.constantValue)) {
        rec.constantValue = die.constantValue;
    } else if (die.constantValue && typeof die.constantValue.integer64 === "string") {
        rec.constantValue = { integer64: die.constantValue.integer64 };
    }
    return rec;
}

function serializeGraph(parsed) {
    const unitIds = new Map();
    const units = [];
    const dies = {};
    for (const [key, die] of parsed.dies || []) {
        if (!die) continue;
        dies[String(key)] = sanitizeDie(die, unitIds, units);
    }
    const childrenMap = {};
    for (const [key, list] of parsed.childrenMap || []) {
        if (Array.isArray(list)) childrenMap[String(key)] = list;
    }
    const parentOf = {};
    for (const [key, parent] of parsed.parentOf || []) {
        if (Number.isSafeInteger(parent) && parent >= 0) parentOf[String(key)] = parent;
    }
    const variables = (parsed.variables || []).map((variable) => ({
        name: String(variable.name || ""),
        ...(Number.isSafeInteger(variable.typeRef) && variable.typeRef >= 0 ? { typeRef: variable.typeRef } : {}),
        linkageName: String(variable.linkageName || ""),
        qualifiedName: String(variable.qualifiedName || ""),
        sourceFile: String(variable.sourceFile || ""),
        ...(Number.isSafeInteger(variable.address) && variable.address >= 0 ? { address: variable.address } : {}),
        ...(Number.isSafeInteger(variable.unitId) && variable.unitId >= 0 ? { unitId: variable.unitId } : {}),
        ...(Number.isSafeInteger(variable.dieOffset) && variable.dieOffset >= 0
            ? { dieOffset: variable.dieOffset }
            : {})
    }));
    const subprograms = (parsed.subprograms || []).map((sub) => ({
        name: String(sub.name || ""),
        linkageName: String(sub.linkageName || ""),
        qualifiedName: String(sub.qualifiedName || "")
    }));
    return {
        dies,
        childrenMap,
        parentOf,
        units,
        variables,
        subprograms,
        diagnostics: []
    };
}

function openGraphSession(parsed, symbols = []) {
    const sessionId = invoke(OP.GRAPH_SESSION_OPEN, {
        graph: serializeGraph(parsed),
        symbols: compactSymbols(symbols)
    });
    return trackSession(sessionId);
}

function hasLiveSession(parsed) {
    const meta = parsed?.[WASM_SESSION];
    return !!(
        meta &&
        !meta.dirty &&
        parsed.dies === meta.dies &&
        parsed.childrenMap === meta.childrenMap &&
        parsed.parentOf === meta.parentOf &&
        parsed.variables === meta.variables &&
        parsed.variables.length === meta.variablesLength
    );
}

function bindVariableSymbols(parsed, symbols) {
    const byAddress = new Map();
    for (const symbol of symbols) {
        const previous = byAddress.get(symbol.address);
        byAddress.set(symbol.address, previous === undefined ? symbol : null);
    }
    const boundVariables = (parsed.variables || []).map((variable) => {
        if (variable.address === undefined) return variable;
        const symbol = byAddress.get(variable.address);
        const elfName = symbol?.elfName;
        if (
            elfName &&
            (variable.linkageName
                ? variable.linkageName === elfName
                : variable.name === elfName ||
                  /^_Z/.test(elfName) ||
                  (elfName.startsWith(variable.name + ".") && /^\d+$/.test(elfName.slice(variable.name.length + 1))))
        ) {
            const prefix = symbol.name.slice(0, symbol.name.length - elfName.length);
            return {
                ...variable,
                linkageName: symbol.name,
                qualifiedName: prefix + (variable.qualifiedName || variable.name)
            };
        }
        if (variable.linkageName) return variable;
        const numberedStatic =
            symbol?.name.startsWith(variable.name + ".") && /^\d+$/.test(symbol.name.slice(variable.name.length + 1));
        return symbol && (/^_Z/.test(symbol.name) || numberedStatic)
            ? { ...variable, linkageName: symbol.name }
            : variable;
    });
    return {
        ...parsed,
        variables: boundVariables
    };
}

function buildVariableTypes(parsed) {
    if (hasLiveSession(parsed)) {
        const meta = parsed[WASM_SESSION];
        const resp = decodeSessionSummaryBinary(
            invoke(OP.SESSION_BIND_SUMMARIZE, {
                sessionId: meta.handle.sessionId,
                symbols: [],
                initResolvers: false
            })
        );
        return new Map(resp.types);
    }
    const entries = invoke(OP.GRAPH_VARIABLE_TYPES, serializeGraph(parsed));
    return new Map(entries);
}

function createCompositeLayoutResolver(parsed) {
    const reused = hasLiveSession(parsed);
    const handle = reused ? parsed[WASM_SESSION].handle : openGraphSession(parsed);
    const resolve = (name) => {
        const resp = invoke(OP.SESSION_LAYOUT, {
            sessionId: handle.sessionId,
            name: String(name || ""),
            includeComposite: true,
            includeRuntime: false
        });
        return attachExpansionSymbols(resp.layout);
    };
    resolve.expandType = (typeRef) => {
        const layout = invoke(OP.SESSION_EXPAND_TYPE, {
            sessionId: handle.sessionId,
            typeRef
        });
        return attachExpansionSymbols(layout);
    };
    resolve.close = () => {
        if (!reused) handle.close();
    };
    return resolve;
}

function buildCompositeLayouts(parsed, onError) {
    if (hasLiveSession(parsed)) {
        const meta = parsed[WASM_SESSION];
        const resolve = createCompositeLayoutResolver(parsed);
        const result = new Map();
        const seen = new Set();
        for (const variable of parsed.variables || []) {
            const key = variable.linkageName || variable.name;
            if (!key || seen.has(key)) continue;
            seen.add(key);
            try {
                const layout = resolve(key);
                if (layout) result.set(key, layout);
            } catch (error) {
                if (onError) onError(key, error);
                else throw error;
            }
        }
        void meta;
        return result;
    }
    const resp = invoke(OP.GRAPH_COMPOSITE_LAYOUTS, {
        graph: serializeGraph(parsed),
        collectErrors: typeof onError === "function"
    });
    if (typeof onError === "function") {
        for (const [name, err] of resp.errors || []) {
            onError(name, Object.assign(new Error(err.message), { code: err.code }));
        }
    }
    return new Map((resp.layouts || []).map(([name, layout]) => [name, attachExpansionSymbols(layout)]));
}

function buildDisplayNames(parsed) {
    const result = new Map();
    const add = (rec) => {
        const key = rec.linkageName || rec.name || "";
        if (!key || result.has(key)) return;
        result.set(key, rec.qualifiedName || rec.name || key);
    };
    for (const v of parsed.variables || []) add(v);
    for (const s of parsed.subprograms || []) add(s);
    return result;
}

module.exports = {
    EXPANSION_TYPE_REF,
    attachExpansionSymbols,
    compactSymbols,
    serializeGraph,
    openGraphSession,
    hasLiveSession,
    bindVariableSymbols,
    encodingToWatchType,
    buildVariableTypes,
    buildCompositeLayouts,
    buildDisplayNames,
    createCompositeLayoutResolver
};
