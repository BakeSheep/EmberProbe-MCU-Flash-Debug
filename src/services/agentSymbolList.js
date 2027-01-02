"use strict";
const { fitPage } = require("./agentPage");
// Agent 变量清单：在扩展已加载的 ELF 符号表（variables.read 解析名称所用的同一份）中搜索并分页。
// 只读，不访问硬件；names 可直接用于 variables.read / watch.add。

const { createSymbolResolver } = require("../elfSymbols");
const MAX_QUERY = 256;
const MAX_COUNT = 200;

function invalid(message) {
    return Object.assign(new Error(message), { code: "INVALID_PARAMS" });
}

function integer(value, fallback, min, max, name) {
    const result = value === undefined ? fallback : value;
    if (!Number.isSafeInteger(result) || result < min || result > max)
        throw invalid(`${name} must be an integer from ${min} to ${max}`);
    return result;
}

function describe(symbol) {
    return {
        name: symbol.name,
        ...(symbol.displayName && symbol.displayName !== symbol.name ? { displayName: symbol.displayName } : {}),
        sourceFile: symbol.sourceFile || symbol.objectFile || "",
        address: "0x" + (Number(symbol.address) >>> 0).toString(16).toUpperCase(),
        size: Number(symbol.size) || 0,
        // DWARF scalar type when known; composites are read through member paths.
        type: symbol.watchType || "",
        composite: !!symbol.isComposite
    };
}

/**
 * @param {{ elf?: any, symbols?: any[] }} elfResult
 * @param {{ userOnly?:boolean, query?: string, start?: number, count?: number }} [params]
 */
function listSymbols(elfResult, params = {}) {
    const query = params?.query ?? "";
    if (typeof query !== "string" || query.length > MAX_QUERY)
        throw invalid(`query must be a string of at most ${MAX_QUERY} characters`);
    const start = integer(params?.start, 0, 0, 10000000, "start");
    const count = integer(params?.count, 50, 1, MAX_COUNT, "count");
    const needle = query.trim().toLowerCase();
    if (params.userOnly !== undefined && typeof params.userOnly !== "boolean")
        throw invalid("userOnly must be boolean");
    const all = Array.isArray(elfResult?.symbols) ? elfResult.symbols : [];
    const symbols = params.userOnly ? all.filter((s) => !s.origin || s.origin === "user") : all;
    const matches = needle
        ? symbols.filter((symbol) =>
              [symbol.name, symbol.displayName, symbol.sourceFile || symbol.objectFile].some((value) =>
                  String(value || "")
                      .toLowerCase()
                      .includes(needle)
              )
          )
        : symbols;
    const page = matches.slice(start, start + count).map(describe);
    return fitPage(
        {
            elf: elfResult?.elf || null,
            query,
            total: matches.length,
            start,
            count: page.length,
            ...(start + page.length < matches.length ? { nextStart: start + page.length } : {}),
            symbols: page
        },
        "symbols",
        start
    );
}

async function describeVariable(host, { name, start, count }) {
    if (typeof name !== "string" || !name.trim() || name.length > 512) throw invalid("Provide one ELF symbol");
    start = integer(start, 0, 0, 10000000, "start");
    count = integer(count, 50, 1, 200, "count");
    const elfSymbols = require("../elfSymbols");
    const parsed = elfSymbols.parseMemberPath(name);
    const baseName = parsed ? parsed.base : name;
    const result = await host._elfView.prepareLayouts([baseName]);
    const symbol = createSymbolResolver(result.symbols)(baseName, name);
    let layout = symbol.compositeLayout;
    let targetNode = null;
    if (parsed?.segments?.length && layout) {
        const resolved = elfSymbols.resolveLayoutPath(symbol, layout, parsed);
        if (resolved) {
            targetNode = resolved.node;
            layout = resolved.node.compositeLayout || (resolved.node.kind === "array" ? resolved.node : null);
        }
    }
    const children = layout?.members || [];
    const members = children
        .slice(start, start + count)
        .map(({ name, offset, byteSize, typeName, watchType, bitSize, bitOffset, compositeLayout, unobservable }) => ({
            name,
            offset,
            byteSize,
            typeName,
            watchType,
            bitSize,
            bitOffset,
            kind: compositeLayout?.kind,
            ...(unobservable ? { unobservable } : {})
        }));
    const length = layout?.totalElements ?? layout?.length;
    const elementSize = layout?.elementType?.byteSize ?? layout?.elementSize;
    return fitPage(
        {
            ...describe(symbol),
            ...(parsed?.segments?.length ? { requestedPath: name } : {}),
            typeName: targetNode?.typeName || symbol.typeName,
            origin: symbol.origin,
            kind: layout?.kind || targetNode?.kind,
            ...(length !== undefined ? { length } : {}),
            ...(elementSize !== undefined ? { elementSize } : {}),
            ...(targetNode?.unobservable ? { unobservable: targetNode.unobservable } : {}),
            start,
            total: children.length,
            members,
            ...(start + members.length < children.length ? { nextStart: start + members.length } : {})
        },
        "members",
        start
    );
}

module.exports = { listSymbols, describeVariable, MAX_COUNT };
