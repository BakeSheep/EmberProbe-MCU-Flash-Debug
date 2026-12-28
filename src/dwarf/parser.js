"use strict";

const { OP, invoke, trackSession, packElfAndCompanions } = require("../elfWasm");
const { readCompanion } = require("./files");

const WASM_SESSION = Symbol("dwarfWasmSession");

// Whole-parse safety budgets. Tests may lower them through options.budgets to exercise degradation
// without millions of DIEs; an override can never raise a budget above its production value.
const DEFAULT_BUDGETS = Object.freeze({
    dies: 2000000,
    units: 20000,
    abbrevs: 20000,
    attrs: 200000,
    sectionBytes: 32 * 1024 * 1024,
    companionBytes: 64 * 1024 * 1024,
    memoryBytes: 384 * 1024 * 1024
});

function parseBudgets(overrides) {
    const budgets = { ...DEFAULT_BUDGETS };
    for (const key of Object.keys(DEFAULT_BUDGETS)) {
        const value = overrides?.[key];
        if (Number.isSafeInteger(value) && value > 0 && value < DEFAULT_BUDGETS[key]) budgets[key] = value;
    }
    return budgets;
}

function loadCompanions(requests, filePath, companionBudget) {
    const loadedPaths = new Set();
    const companions = [];
    const loadedBuffers = [];
    const companionDiagnostics = [];
    let externalBytes = 0;
    let companionBudgetError = null;

    for (const req of requests) {
        try {
            if (loadedBuffers.length >= 32) throw new Error("Split DWARF companion count exceeds 32");
            const companion = readCompanion(
                { dwoName: req.dwoName, compDir: req.compDir },
                filePath,
                companionBudget - externalBytes
            );
            if (loadedPaths.has(companion.path)) continue;
            loadedPaths.add(companion.path);
            companions.push(companion.identity);
            externalBytes += companion.buffer.length;
            loadedBuffers.push({
                parentUnitId: req.parentUnitId,
                path: companion.path,
                buffer: companion.buffer
            });
        } catch (error) {
            if (error.code === "DWARF_BUDGET_EXCEEDED") {
                companionBudgetError = error.message;
                break;
            }
            if (error.paths) companions.push(...error.paths);
            companionDiagnostics.push({
                code: error.code || "DWARF_COMPANION_MISSING",
                stage: "sections",
                message: error.message
            });
        }
    }
    return { companions, loadedBuffers, companionDiagnostics, companionBudgetError };
}

/**
 * Opens a Rust `gimli` WASM DWARF session. When `includeGraph` is false (default for
 * `elfWorker` and `parseDwarf`), the full DIE tree stays in WASM linear memory with zero
 * JS object serialization overhead.
 */
function parseDwarfSession(buffer, options = {}) {
    const elf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const budgets = parseBudgets(options.budgets);
    const includeGraph = !!options.includeGraph;
    const baseReq = {
        hasFilePath: !!options.filePath,
        budgets,
        includeGraph,
        includeVariables: options.includeVariables !== false,
        compactVariables: !!options.compactVariables
    };

    // Pass raw ELF bytes directly on the initial call to avoid a full Buffer.concat copy.
    let response = invoke(OP.SESSION_OPEN, { ...baseReq, companionsResolved: false, rawElf: true }, elf);
    let companions = [];

    if (response.needsCompanions) {
        const loaded = loadCompanions(response.companionRequests || [], options.filePath, budgets.companionBytes);
        companions = loaded.companions;
        const hasBuffers = loaded.loadedBuffers.length > 0;
        response = invoke(
            OP.SESSION_OPEN,
            {
                ...baseReq,
                companionsResolved: true,
                rawElf: !hasBuffers,
                companionDiagnostics: loaded.companionDiagnostics,
                companionBudgetError: loaded.companionBudgetError
            },
            hasBuffers ? packElfAndCompanions(elf, loaded.loadedBuffers) : elf
        );
    }

    const handle = trackSession(response.sessionId);
    return { response, handle, companions };
}

function hydrateGraph(graph, handle, companions) {
    const units = (graph.units || []).map((unit) => ({ ...unit, input: { parent: null } }));
    for (const unit of units) {
        if (unit.parentUnitId !== undefined && units[unit.parentUnitId]) {
            unit.input.parent = units[unit.parentUnitId];
        }
    }

    const sessionMeta = {
        handle,
        dirty: false,
        dies: null,
        childrenMap: null,
        parentOf: null,
        variables: null,
        variablesLength: 0
    };
    const dies = new Map();
    const rawDies = graph.dies || {};
    for (const key in rawDies) {
        const die = rawDies[key];
        if (die.unitId !== undefined && units[die.unitId]) die.unit = units[die.unitId];
        dies.set(Number(key), die);
    }

    const childrenMap = new Map();
    const rawChildren = graph.childrenMap || {};
    for (const key in rawChildren) {
        childrenMap.set(Number(key), rawChildren[key]);
    }

    const parentOf = new Map();
    const rawParents = graph.parentOf || {};
    for (const key in rawParents) {
        parentOf.set(Number(key), rawParents[key]);
    }

    const variables = (graph.variables || []).map((variable) => {
        const concrete = variable.dieOffset !== undefined ? dies.get(variable.dieOffset) : null;
        const unit = variable.unitId !== undefined ? units[variable.unitId] : concrete?.unit;
        return {
            ...(concrete || {}),
            ...variable,
            ...(unit ? { unit } : {})
        };
    });

    // Track in-place mutations by unit tests so cached WASM sessions are never used when stale.
    const markDirty = (map) => {
        const origSet = map.set.bind(map);
        const origDel = map.delete.bind(map);
        const origClear = map.clear.bind(map);
        map.set = (k, v) => {
            sessionMeta.dirty = true;
            return origSet(k, v);
        };
        map.delete = (k) => {
            sessionMeta.dirty = true;
            return origDel(k);
        };
        map.clear = () => {
            sessionMeta.dirty = true;
            return origClear();
        };
    };
    markDirty(dies);
    markDirty(childrenMap);
    markDirty(parentOf);
    sessionMeta.dies = dies;
    sessionMeta.childrenMap = childrenMap;
    sessionMeta.parentOf = parentOf;
    sessionMeta.variables = variables;
    sessionMeta.variablesLength = variables.length;

    const result = {
        dies,
        childrenMap,
        parentOf,
        variables,
        subprograms: graph.subprograms || [],
        diagnostics: graph.diagnostics || [],
        companions,
        partial: graph.partial ?? null
    };
    Object.defineProperty(result, WASM_SESSION, { value: sessionMeta });
    return result;
}

function parseDwarfInternal(buffer, options = {}) {
    const { response, handle, companions } = parseDwarfSession(buffer, { ...options, includeGraph: true });
    return hydrateGraph(response.graph, handle, companions);
}

module.exports = {
    parseDwarfInternal,
    parseDwarfSession,
    DEFAULT_BUDGETS,
    WASM_SESSION
};
