"use strict";

const {
    formatPointer,
    isPointeeEntry,
    runtimeContainsReference,
    runtimeMemberRoute,
    runtimeReferenceRoot
} = require("../webview/runtime");
const { MAX_RUNTIME_HISTORY_LEAVES, runtimeTreeLeaves } = require("./runtimeExpansion");
const { runtimeFailureReason } = require("./runtimeObjectReader");

// `char *` and `const char *` (plain, signed or unsigned char) name C strings.
const CHAR_POINTER = /^(?:const\s+|volatile\s+)*(?:(?:un)?signed\s+)?char(?:\s+const|\s+volatile)*\s*\*$/;

function annotatePointer(node, spec, symbolizer) {
    if (!node.isPointer && !spec?.isPointer) return node;
    const pointerTarget = node.pointerTarget || spec?.pointerTarget;
    // Pointers followed by the runtime reader keep their address in pointerValue.
    const value = node.pointerValue ?? node.value;
    const decoded = { ...node, isPointer: true, pointerTarget, valueText: formatPointer(value) };
    const isVtable =
        (node.memberRole || spec?.memberRole) === "artificial" && /(?:^|\.)_vptr/.test(node.name || spec?.name || "");
    const info = symbolizer?.resolve(value, isVtable ? "vtable" : pointerTarget || "data");
    if (info) {
        decoded.pointerText = info.text;
        decoded.pointerInfo = info;
    }
    if (pointerTarget !== "function" && CHAR_POINTER.test(String(node.typeName || spec?.typeName || "").trim())) {
        const text = symbolizer?.stringAt?.(value);
        if (text) decoded.pointerString = text;
    }
    return decoded;
}

// Runtime samples are shared by consumers. Copy only changed nodes so annotations
// cannot leak into another panel or change the worker's numeric values.
function annotatePointerTree(node, symbolizer, spec = node) {
    if (!node) return node;
    let decoded = annotatePointer(node, spec, symbolizer);
    if (node.members) {
        const dynamicTypes = new Set();
        let changed = false;
        const members = node.members.map((member) => {
            const child = annotatePointerTree(member, symbolizer);
            changed ||= child !== member;
            if (child.pointerInfo?.kind === "vtable") dynamicTypes.add(child.pointerInfo.dynamicTypeName);
            if ((child.isBase || /^@base\d+$/.test(child.name)) && child.dynamicTypeName)
                dynamicTypes.add(child.dynamicTypeName);
            return child;
        });
        if (changed) decoded = { ...decoded, members };
        if (dynamicTypes.size === 1 && ["class", "struct"].includes(node.kind))
            decoded = { ...decoded, dynamicTypeName: dynamicTypes.values().next().value };
    }
    if (node.elements) {
        let changed = false;
        const elements = node.elements.map((element) => {
            const child = annotatePointerTree(element, symbolizer, node.elementType || element);
            changed ||= child !== element;
            return child;
        });
        if (changed) decoded = { ...decoded, elements };
    }
    return decoded;
}

function sidebarScalarMetadata(node, writeContext) {
    if (writeContext === undefined) return {};
    return {
        writeContext,
        address: node.address,
        type: node.type,
        typeName: node.typeName,
        ...(typeof node.writeRestriction === "string"
            ? { writeRestriction: node.writeRestriction, isBoolean: !!node.isBoolean }
            : {}),
        ...(node.stale || node.unavailable || node.unavailableCode || node.unobservable ? { stale: true } : {})
    };
}

// Nearest runtime composite in `names` whose sampled tree contains `name`.
function runtimeTreeOwner(name, names) {
    let owner = null;
    for (const candidate of names)
        if ((!owner || candidate.length > owner.length) && runtimeMemberRoute(name, candidate)) owner = candidate;
    return owner;
}

function runtimeTreeLeaf(tree, route) {
    let node = tree;
    for (const name of route) {
        if (!node || node.stale) return node;
        if (node.unavailableCode)
            return { unavailableCode: node.unavailableCode, unavailableDetail: node.unavailableDetail };
        node = node.members?.find((member) => member.name === name);
    }
    return node;
}

function canDeriveRuntimeMember(item) {
    return item?.runtimeLayout && !item.isComposite && !item.runtimeLeaf && !item.runtimeSeparateRead;
}

// Paths of `item` that one list opens: its view's expansions, the root of an expanded pointee,
// and the route to every runtime member the list takes from this item's tree.
function runtimeOpenPaths(item, list, expansions) {
    const paths = new Set(Array.isArray(expansions[item.name]) ? expansions[item.name] : []);
    if (isPointeeEntry(item)) paths.add("");
    const parents = list.filter((entry) => entry?.runtimeLayout && entry.isComposite).map((entry) => entry.name);
    for (const member of list) {
        if (
            !member?.runtimeLayout ||
            member.isComposite ||
            member.runtimeSeparateRead ||
            runtimeTreeOwner(member.name, parents) !== item.name
        )
            continue;
        let path = "";
        paths.add(path);
        for (const name of runtimeMemberRoute(member.name, item.name)) paths.add((path += "." + name));
    }
    return paths;
}

// The entries of a list that are sampled: a view that samples open trees only names each closed entry
// with no root path. Entries it does not name, such as plain scalars, are always read.
function openWatchItems(list, expansions) {
    return (list || []).filter((item) => {
        const paths = expansions?.[item?.name];
        return !Array.isArray(paths) || paths.includes("");
    });
}

// Merges the watch lists of several consumers into one raw byte read plan. Same-named scalars use the widest width;
// composites are read over their whole memory range. `runtimeExpansions[i]` limits list i's runtime objects to the
// paths its view opened; a missing entry reads them whole. A runtime object shared by several lists reads the union.
function buildActiveReadPlan(watchLists, elfSymbols, runtimeExpansions = []) {
    const byName = new Map();
    const opened = new Map();
    const add = (item, list, expansions) => {
        if (!item?.name) return;
        if (item.runtimeLayout) {
            const { layoutExpansions, layoutExpansionGeneration, compositeLayout, runtimeExpanded, ...runtime } = item;
            byName.set(item.name, runtime);
            if (!expansions || opened.get(item.name) === null) opened.set(item.name, null);
            else
                opened.set(
                    item.name,
                    new Set([...(opened.get(item.name) || []), ...runtimeOpenPaths(item, list, expansions)])
                );
            return;
        }
        if (item.isComposite && item.compositeLayout) {
            const sym = item;
            const leaves = elfSymbols.expandCompositeLeaves(sym, item.compositeLayout, null);
            if (!leaves.length) return;
            const totalSize =
                Number(item.size) ||
                leaves.reduce((max, leaf) => Math.max(max, leaf.address - (Number(item.address) >>> 0) + leaf.size), 0);
            const prev = byName.get(item.name);
            if (!prev || totalSize > prev.size || !prev.isComposite) {
                byName.set(item.name, { name: item.name, address: item.address, size: totalSize, isComposite: true });
            }
            return;
        }
        const size = Number.isInteger(item.bitSize)
            ? Math.ceil((Number(item.bitOffset) + item.bitSize) / 8)
            : elfSymbols.typeByteLength(item.type);
        if (!Number.isSafeInteger(size) || size <= 0 || size > 9) return;
        const prev = byName.get(item.name);
        if (!prev)
            byName.set(item.name, {
                name: item.name,
                address: item.address,
                size,
                ...(Number.isInteger(item.bitSize) ? { bitSize: item.bitSize } : {})
            });
        else if (!prev.isComposite && size > prev.size) prev.size = size;
    };
    // A runtime member whose runtime parent is read for every list watching it adds no read:
    // its value comes from the parent's tree (see decodeConsumerSamples).
    const derived = new Set();
    const lists = (watchLists || []).map((list) => list || []);
    for (const list of lists) for (const item of list) if (canDeriveRuntimeMember(item)) derived.add(item.name);
    for (const name of derived)
        for (const list of lists) {
            const leaf = list.find((item) => item?.name === name);
            if (!leaf) continue;
            const parents = list.filter((item) => item?.runtimeLayout && item.isComposite).map((item) => item.name);
            if (!canDeriveRuntimeMember(leaf) || !runtimeTreeOwner(name, parents)) derived.delete(name);
        }
    lists.forEach((list, index) => {
        const expansions = runtimeExpansions[index];
        for (const item of list) if (!derived.has(item?.name)) add(item, list, expansions);
    });
    return Array.from(byName.values(), (item) =>
        opened.get(item.name) ? { ...item, runtimeExpanded: [...opened.get(item.name)].sort() } : item
    );
}

// A fixed composite is already read as a whole. Keep its scalar leaves in history
// before they are selected for drawing, without adding hardware reads. `runtimeLeaves`
// are scalars recorded from sampled runtime trees (see collectRuntimeHistoryLeaves).
function buildChartHistoryItems(items, elfSymbols, runtimeLeaves = []) {
    const byName = new Map();
    const runtimeOwners = new Set(
        (items || []).filter((item) => item.isComposite && item.runtimeLayout).map((item) => item.name)
    );
    for (const leaf of runtimeLeaves) if (runtimeOwners.has(leaf.runtimeOwner)) byName.set(leaf.name, leaf);
    for (const item of items || []) {
        if (!item.isComposite || !item.compositeLayout || item.runtimeLayout) continue;
        for (const leaf of elfSymbols.expandCompositeLeaves(item, item.compositeLayout, null))
            byName.set(leaf.path, { ...leaf, name: leaf.path, parentName: item.name, parentAddress: item.address });
    }
    for (const item of items || []) {
        if (item.isComposite) continue;
        const leaf = byName.get(item.name);
        const same = leaf && ["type", "address", "bitOffset", "bitSize"].every((key) => leaf[key] === item[key]);
        // History descriptors need scalar metadata, not the DWARF graphs used for acquisition.
        const { runtimeLayout: _runtime, compositeLayout: _composite, layoutExpansions: _expansions, ...scalar } = item;
        byName.set(item.name, same ? { ...leaf, ...scalar } : scalar);
    }
    return [...byName.values()];
}

// Scalar samples of one waveform view's runtime trees, recorded as silent history channels.
// `known` maps leaf names to history items and grows (up to a limit) as new leaves appear;
// `expansions` (null: everything sampled) limits recording to the parts this view opened,
// even when another consumer reads more of the same object.
function collectRuntimeHistoryLeaves(compositeSamples, items, expansions, known) {
    const owners = new Map(
        (items || []).filter((item) => item.isComposite && item.runtimeLayout).map((item) => [item.name, item])
    );
    const samples = [];
    let added = false;
    for (const sample of compositeSamples || []) {
        const owner = owners.get(sample.name);
        if (!owner || !sample.tree) continue;
        const paths = expansions && runtimeOpenPaths(owner, items, expansions);
        for (const { path, node } of runtimeTreeLeaves(sample.tree, paths && ((entry) => paths.has(entry)))) {
            if (!path) continue;
            const name = owner.name + path;
            if (known.get(name)?.type !== node.type) {
                if (!known.has(name) && known.size >= MAX_RUNTIME_HISTORY_LEAVES) continue;
                known.set(name, { name, type: node.type, address: owner.address, runtimeOwner: owner.name });
                added = true;
            }
            samples.push({
                name,
                value: node.value,
                valueText: node.valueText ?? null,
                ...(node.enumText ? { enumText: node.enumText } : {}),
                t: sample.t
            });
        }
    }
    return { samples, added };
}

function writableRamSectionRanges(sections) {
    const SHF_WRITE = 1;
    const SHF_ALLOC = 2;
    return (Array.isArray(sections) ? sections : [])
        .filter(
            (section) =>
                (Number(section.flags) & (SHF_WRITE | SHF_ALLOC)) === (SHF_WRITE | SHF_ALLOC) &&
                Number(section.size) > 0
        )
        .map((section) => ({
            name: section.name || "",
            start: Number(section.addr),
            end: Number(section.addr) + Number(section.size)
        }))
        .filter(
            (range) =>
                Number.isSafeInteger(range.start) &&
                Number.isSafeInteger(range.end) &&
                range.start >= 0 &&
                range.end <= 0x100000000 &&
                range.end > range.start
        );
}

// Memory a runtime object's pointers may lead to: every allocated ELF section plus the linker-script
// heap/stack region (`memory.runtimeRegions`, see parseElfSections). The managed sampler separately
// verifies root storage before admitting a watch.
function runtimePointerRanges(sections, regions = []) {
    const SHF_ALLOC = 2;
    const valid = (start, end) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end > start;
    return [
        ...(Array.isArray(sections) ? sections : [])
            .filter((section) => section.flags & SHF_ALLOC && section.size > 0)
            .map((section) => ({ start: section.addr, end: section.addr + section.size })),
        ...(Array.isArray(regions) ? regions : []).map((region) => ({ start: region.start, end: region.end }))
    ].filter((range) => valid(range.start, range.end) && range.end <= 0x100000000);
}

function runtimeWritableRanges(memory) {
    const sections = memory?.sections || [];
    // A stack top alone does not prove that the intervening addresses are writable heap.
    const regions = (memory?.runtimeRegions || []).filter(
        (region) =>
            region.writable === true &&
            Number.isSafeInteger(region.start) &&
            Number.isSafeInteger(region.end) &&
            region.start > 0 &&
            region.end > region.start &&
            region.end <= 0x100000000 &&
            !sections.some(
                (section) =>
                    section.flags & 2 &&
                    !(section.flags & 1) &&
                    section.addr < region.end &&
                    region.start < section.addr + section.size
            )
    );
    return [...writableRamSectionRanges(sections), ...regions];
}

function filterRuntimeRamPlan(items, sections, regions = []) {
    const ranges = writableRamSectionRanges(sections);
    const runtimeRanges = runtimePointerRanges(sections, regions);
    const runtimeWriteRanges = runtimeWritableRanges({ sections, runtimeRegions: regions });
    // Only initialized, allocated, read-only data can contain a flash-backed reference slot.
    const referenceStorage = runtimePointerRanges(
        (sections || []).filter((section) => section.type === 1 && (section.flags & 7) === 2)
    );
    const allowed = [];
    const denied = [];
    for (const item of Array.isArray(items) ? items : []) {
        const address = Number(item?.address);
        const size = Number(item?.size);
        const end = address + size;
        const referenceRoot = runtimeReferenceRoot(item?.runtimeLayout);
        const valid =
            Number.isInteger(address) &&
            Number.isInteger(size) &&
            address >= 0 &&
            size > 0 &&
            Number.isSafeInteger(end) &&
            end <= 0x100000000 &&
            (ranges.some((range) => address >= range.start && end <= range.end) ||
                (referenceStorage.some((range) => address >= range.start && end <= range.end) &&
                    (referenceRoot
                        ? size === 4 && referenceRoot.byteSize === size
                        : item.runtimeReferencePath && runtimeContainsReference(item.runtimeLayout))));
        (valid ? allowed : denied).push(item.runtimeLayout ? { ...item, runtimeRanges, runtimeWriteRanges } : item);
    }
    return { allowed, denied, ranges };
}

// Reordering watch cards keeps the same reads; only a changed set refreshes the paused snapshot.
// Session start and plan refreshes must build the key the same way, or the first refresh of a
// session (e.g. saving a write-list value) looks like a plan change and aborts an in-flight write.
function debugReadPlanKey(items) {
    return items
        .map((item) => `${item.name}:${item.address}:${item.size}:${item.runtimeExpanded?.join(",") ?? "*"}`)
        .sort()
        .join("|");
}
function nextLivePanelId(entries) {
    const used = entries instanceof Map ? entries : new Map((entries || []).map((id) => [Number(id), true]));
    let id = 1;
    while (used.has(id)) id++;
    return id;
}

function selectFocusedPanel(entries) {
    let focused = null;
    const values = entries instanceof Map ? entries.values() : entries || [];
    for (const entry of values) {
        if (entry?.disposed || entry?.ready === false) continue;
        if (!focused || Number(entry.focusOrder) > Number(focused.focusOrder)) focused = entry;
    }
    return focused;
}

function selectPausedDebugReadSession(debugBridge) {
    if (debugBridge?.agentStatus?.().state !== "paused") return null;
    return {
        readOnce(items) {
            return debugBridge.readPausedItems(items);
        }
    };
}

// Per-consumer decoding: the same raw bytes can be decoded with each panel's own type or composite layout.
class LiveWatchService {
    constructor(elfSymbols, pointerSymbolizer = null) {
        this.elfSymbols = elfSymbols;
        this.pointerSymbolizer = pointerSymbolizer;
        this.latestSidebarSamples = new Map();
        this.pointerSymbolsDirty = false;
        this.pointerMetadataChanged = false;
    }

    setElfResult(result, metadataChanged = false) {
        this.elfResult = result;
        this.pointerSymbolsDirty = true;
        this.pointerMetadataChanged ||= metadataChanged;
    }

    // The bound SVD model names peripheral register targets; null when none is configured.
    setPeripheralModel(model) {
        this.pointerSymbolizer?.updatePeripherals?.(model);
    }

    decodeHistorySamples(samples, time, items, decodedScalars = []) {
        const raw = new Map(samples.map((sample) => [sample.name, sample]));
        const decoded = new Map(decodedScalars.map((sample) => [sample.name, sample]));
        const result = [];
        const selected = [];
        const types = new Map();
        for (const item of items) {
            if (decoded.has(item.name)) {
                result.push(decoded.get(item.name));
                continue;
            }
            let sample = raw.get(item.name);
            if (!sample && item.parentName) {
                const parent = raw.get(item.parentName);
                if (parent) {
                    const offset = item.address - item.parentAddress;
                    const width = Number.isInteger(item.bitSize)
                        ? Math.ceil((Number(item.bitOffset) + item.bitSize) / 8)
                        : this.elfSymbols.typeByteLength(item.type);
                    sample = {
                        name: item.name,
                        t: parent.t,
                        diagnostic: parent.diagnostic,
                        bytes:
                            parent.bytes && offset >= 0 && offset + width <= parent.bytes.length
                                ? parent.bytes.slice(offset, offset + width)
                                : null
                    };
                }
            }
            if (!sample) continue;
            selected.push(sample);
            types.set(item.name, Number.isInteger(item.bitSize) || item.enumInfo || item.isPointer ? item : item.type);
        }
        return result.concat(this.decodeConsumerSamples(selected, time, types, null).scalarSamples);
    }

    decodeConsumerSamples(samples, time, typeMap, compositeMap, latestSamples, writeContext = undefined) {
        if (this.pointerSymbolsDirty) {
            this.pointerSymbolizer?.updateElf(this.elfResult, this.pointerMetadataChanged);
            this.pointerSymbolsDirty = false;
            this.pointerMetadataChanged = false;
        }
        const scalarSamples = [];
        const compositeSamples = [];
        const latest = latestSamples || new Map();
        const scope = writeContext === undefined ? {} : { writeContext };
        for (const sample of samples || []) {
            if (!typeMap?.has(sample.name) && !compositeMap?.has(sample.name)) continue;
            const sampleTime = Number.isFinite(sample.t) ? sample.t : time;
            if (sample.diagnostic) {
                // Views pick the notice from the code; the reader's message stays available as detail.
                const code = sample.diagnostic.code;
                const decoded = compositeMap?.has(sample.name)
                    ? {
                          name: sample.name,
                          tree: {
                              kind: "class",
                              members: [],
                              partial: true,
                              unavailable: code?.startsWith("LIVE_")
                                  ? runtimeFailureReason(code)
                                  : sample.diagnostic.message,
                              ...(code ? { unavailableCode: code } : {}),
                              ...(sample.diagnostic.message ? { unavailableDetail: sample.diagnostic.message } : {})
                          },
                          diagnostic: sample.diagnostic,
                          ...scope,
                          t: sampleTime
                      }
                    : {
                          name: sample.name,
                          value: null,
                          valueText: "<unavailable: " + sample.diagnostic.message + ">",
                          diagnostic: sample.diagnostic,
                          ...scope,
                          t: sampleTime
                      };
                ("tree" in decoded ? compositeSamples : scalarSamples).push(decoded);
                latest.set(sample.name, decoded);
                continue;
            }
            const composite = compositeMap?.get(sample.name);
            const typeSpec = typeMap?.get(sample.name);
            this.pointerSymbolizer?.addRuntimeLayout(
                composite?.runtimeLayout || composite?.layout?.runtimeLayout || typeSpec?.runtimeLayout
            );
            if (sample.runtimeTree) {
                const tree = annotatePointerTree(sample.runtimeTree, this.pointerSymbolizer, typeSpec);
                if (tree.kind === "scalar") {
                    // A held scalar keeps the value it showed and adds no chart point.
                    if (tree.stale && writeContext === undefined) continue;
                    const decoded = {
                        name: sample.name,
                        value: tree.value,
                        valueText: tree.valueText,
                        ...(tree.stringPreview ? { stringPreview: true } : {}),
                        ...(tree.isPointer ? { isPointer: true, pointerTarget: tree.pointerTarget } : {}),
                        ...(tree.pointerText ? { pointerText: tree.pointerText, pointerInfo: tree.pointerInfo } : {}),
                        ...(tree.pointerString ? { pointerString: tree.pointerString } : {}),
                        ...(tree.enumText ? { enumText: tree.enumText } : {}),
                        ...sidebarScalarMetadata(tree, writeContext),
                        t: sampleTime
                    };
                    scalarSamples.push(decoded);
                    latest.set(sample.name, decoded);
                } else {
                    const decoded = { name: sample.name, tree, t: sampleTime, ...scope };
                    compositeSamples.push(decoded);
                    latest.set(sample.name, decoded);
                }
                continue;
            }
            if (composite) {
                const tree =
                    sample.bytes && composite.layout
                        ? this.elfSymbols.decodeComposite(sample.bytes, composite.layout, {
                              name: sample.name,
                              ...composite
                          })
                        : null;
                if (tree || writeContext !== undefined) {
                    const decoded = {
                        name: sample.name,
                        tree: tree ? annotatePointerTree(tree, this.pointerSymbolizer) : { kind: "class", stale: true },
                        ...scope,
                        t: sampleTime
                    };
                    compositeSamples.push(decoded);
                    latest.set(sample.name, decoded);
                }
                continue;
            }
            if (!typeSpec) continue;
            const type = typeof typeSpec === "string" ? typeSpec : typeSpec.type;
            const bitfield = typeof typeSpec === "object" && Number.isInteger(typeSpec.bitSize);
            const bitValue =
                bitfield && sample.bytes
                    ? this.elfSymbols.decodeBitfieldValue(sample.bytes, type, typeSpec.bitOffset, typeSpec.bitSize)
                    : null;
            const decoded = {
                name: sample.name,
                value: bitValue
                    ? bitValue.value
                    : sample.bytes
                      ? this.elfSymbols.decodeValue(sample.bytes, type)
                      : null,
                valueText: bitValue
                    ? bitValue.valueText
                    : sample.bytes
                      ? this.elfSymbols.decodeValueText(sample.bytes, type)
                      : null,
                ...sidebarScalarMetadata(
                    { address: sample.address ?? typeSpec.address, type, typeName: typeSpec.typeName },
                    writeContext
                ),
                t: sampleTime
            };
            const displayed = annotatePointer(
                typeSpec.enumInfo
                    ? { ...decoded, enumText: this.elfSymbols.enumValueText(decoded, typeSpec.enumInfo) }
                    : decoded,
                typeSpec,
                this.pointerSymbolizer
            );
            scalarSamples.push(displayed);
            latest.set(sample.name, displayed);
        }
        this._deriveRuntimeMembers(samples, time, typeMap, scalarSamples, latest, writeContext);
        return { scalarSamples, compositeSamples };
    }

    // Scalars inside a sampled runtime object reuse that object's tree for this cycle.
    _deriveRuntimeMembers(samples, time, typeMap, scalarSamples, latest, writeContext) {
        if (!typeMap?.size) return;
        const owners = new Map();
        for (const sample of samples || [])
            if (sample?.runtimeTree || sample?.diagnostic) owners.set(sample.name, sample);
        if (!owners.size) return;
        const decodedNames = new Set(scalarSamples.map((sample) => sample.name));
        for (const sample of samples || []) decodedNames.add(sample.name);
        for (const [name, spec] of typeMap) {
            if (decodedNames.has(name) || spec?.runtimeSeparateRead) continue;
            const ownerName = runtimeTreeOwner(name, owners.keys());
            if (!ownerName) continue;
            const owner = owners.get(ownerName);
            const sampleTime = Number.isFinite(owner.t) ? owner.t : time;
            const route = runtimeMemberRoute(name, ownerName);
            const scope = writeContext === undefined ? {} : { writeContext, sampleOwner: ownerName };
            const node = owner.runtimeTree && runtimeTreeLeaf(owner.runtimeTree, route);
            // A held value is not new data: the member keeps what it showed and records no point.
            if (node?.stale) {
                if (writeContext !== undefined) {
                    const held = { name, ...latest.get(name), ...scope, t: sampleTime, stale: true };
                    scalarSamples.push(held);
                    latest.set(name, held);
                }
                continue;
            }
            const value = node?.pointerValue ?? node?.value;
            let decoded;
            if (value === undefined || node?.kind === "unavailable" || (value === null && node?.unavailableCode)) {
                const diagnostic = owner.diagnostic || {
                    code: node?.unavailableCode || "LIVE_MEMBER_MISSING",
                    message:
                        node?.unavailableDetail || "Runtime member unavailable: " + name.slice(ownerName.length + 1)
                };
                decoded = {
                    name,
                    value: null,
                    valueText: "<unavailable: " + diagnostic.message + ">",
                    diagnostic,
                    ...scope,
                    t: sampleTime
                };
            } else {
                const leaf = annotatePointer(
                    { ...node, value },
                    typeof spec === "object" ? spec : null,
                    this.pointerSymbolizer
                );
                decoded = {
                    name,
                    value: leaf.value,
                    valueText: leaf.valueText ?? null,
                    ...(leaf.isPointer ? { isPointer: true, pointerTarget: leaf.pointerTarget } : {}),
                    ...(leaf.pointerText ? { pointerText: leaf.pointerText, pointerInfo: leaf.pointerInfo } : {}),
                    ...(leaf.pointerString ? { pointerString: leaf.pointerString } : {}),
                    ...(leaf.enumText ? { enumText: leaf.enumText } : {}),
                    ...sidebarScalarMetadata(leaf, writeContext),
                    ...scope,
                    t: sampleTime
                };
            }
            scalarSamples.push(decoded);
            latest.set(name, decoded);
        }
    }
}

module.exports = {
    LiveWatchService,
    buildActiveReadPlan,
    openWatchItems,
    buildChartHistoryItems,
    debugReadPlanKey,
    collectRuntimeHistoryLeaves,
    nextLivePanelId,
    selectFocusedPanel,
    selectPausedDebugReadSession,
    filterRuntimeRamPlan,
    runtimePointerRanges,
    writableRamSectionRanges,
    runtimeWritableRanges
};
