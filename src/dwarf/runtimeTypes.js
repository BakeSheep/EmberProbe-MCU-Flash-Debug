"use strict";

const { OP, invoke, packSymbolsBinary } = require("../elfWasm");
const { WASM_SESSION } = require("./parser");
const { compactSymbols, hasLiveSession, openGraphSession } = require("./types");

const STORAGE_NODE_STL = new Set([
    "list",
    "forward_list",
    "map",
    "multimap",
    "set",
    "multiset",
    "unordered_map",
    "unordered_multimap",
    "unordered_set",
    "unordered_multiset"
]);

function needsFullGraph(layout) {
    if (!layout || !Array.isArray(layout.types)) return false;
    return layout.types.some(
        (type) =>
            STORAGE_NODE_STL.has(type.stl) ||
            (Array.isArray(type.fields) && type.fields.some((field) => String(field.name || "").startsWith("_vptr")))
    );
}

// Collects only the DIEs reachable from `name`'s variable entries without iterating `parsed.dies`.
function reachableSubgraph(parsed, name) {
    const dies = new Map();
    const childrenMap = new Map();
    const variables = (parsed.variables || []).filter((v) => (v.linkageName || v.name) === name);
    const pending = variables.map((v) => v.typeRef).filter((ref) => ref !== undefined);
    const seen = new Set();
    while (pending.length) {
        const ref = pending.pop();
        if (ref === undefined || seen.has(ref)) continue;
        seen.add(ref);
        const die = parsed.dies?.get(ref);
        if (!die) continue;
        dies.set(ref, die);
        if (die.typeRef !== undefined) pending.push(die.typeRef);
        const children = parsed.childrenMap?.get(ref);
        if (Array.isArray(children) && children.length) {
            childrenMap.set(ref, children);
            for (const child of children) pending.push(child);
        }
    }
    return { dies, childrenMap, variables, subprograms: [] };
}

function invokeRuntimeLayout(sessionId, name, onError, packedSymbols = null) {
    const resp = invoke(
        OP.SESSION_LAYOUT,
        {
            sessionId,
            name: String(name || ""),
            includeComposite: false,
            includeRuntime: true
        },
        packedSymbols
    );
    if (typeof onError === "function") {
        for (const err of resp.runtimeErrors || []) {
            onError(name, Object.assign(new Error(err.message), { code: err.code }));
        }
    }
    return resp.runtimeLayout ?? null;
}

function createRuntimeLayoutResolver(parsed, symbols = []) {
    const hasSymbols = Array.isArray(symbols) && symbols.length > 0;
    const reused = hasLiveSession(parsed);
    const packedSymbols = reused && hasSymbols ? packSymbolsBinary(symbols) : null;
    let fullHandle = reused ? parsed[WASM_SESSION].handle : null;

    const resolve = (name, onError) => {
        if (fullHandle) {
            return invokeRuntimeLayout(fullHandle.sessionId, name, onError, packedSymbols);
        }
        const sub = reachableSubgraph(parsed, name);
        const subHandle = openGraphSession(sub, []);
        try {
            let layout = null;
            const probeErrors = [];
            layout = invokeRuntimeLayout(subHandle.sessionId, name, (_sym, err) => probeErrors.push(err));
            if (needsFullGraph(layout)) {
                fullHandle = openGraphSession(parsed, symbols);
                return invokeRuntimeLayout(fullHandle.sessionId, name, onError);
            }
            if (typeof onError === "function") {
                for (const err of probeErrors) onError(name, err);
            }
            return layout;
        } finally {
            subHandle.close();
        }
    };
    resolve.close = () => {
        if (fullHandle && !reused) {
            fullHandle.close();
            fullHandle = null;
        }
    };
    return resolve;
}

function resolveRuntimeLayout(name, resolver, onError) {
    try {
        return resolver(name, onError);
    } catch (error) {
        onError?.(name, error);
        return null;
    }
}

module.exports = { createRuntimeLayoutResolver, resolveRuntimeLayout, compactSymbols };
