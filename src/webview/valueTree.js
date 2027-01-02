"use strict";
// Watch values shared by the sidebar and live watch pages: value text, remembered pointer targets and
// the member tree of composite watches. Each page passes an adapter for what differs between them
// (see `create`); the chart adds number bases, curve swatches and array ranges.
(function (root, factory) {
    const commonJs = typeof module === "object" && module.exports;
    const valueTree = factory(commonJs ? require("./runtime") : root.EmberProbeRuntime);
    if (commonJs) module.exports = valueTree;
    else root.EmberProbeValueTree = valueTree;
})(typeof globalThis === "object" ? globalThis : this, function (runtime) {
    function fmtNum(v) {
        if (v === null || v === undefined || !Number.isFinite(Number(v))) return "—";
        v = Number(v);
        if (Number.isInteger(v)) return String(v);
        const a = Math.abs(v);
        return a !== 0 && (a >= 1e7 || a < 1e-4) ? v.toExponential(4) : String(Number(v.toFixed(5)));
    }
    // A radix of 16 or 2 shows the number with a 0x/0b prefix; anything else shows it as read.
    function fmtExact(value, valueText, enumText, radix) {
        if (radix === 16 || radix === 2) {
            // Keep exact 64-bit readings out of Number; fractional values use numerical base conversion.
            const number =
                valueText != null && /^-?\d{1,20}$/.test(String(valueText))
                    ? BigInt(valueText)
                    : value != null && Number.isFinite(value)
                      ? value
                      : null;
            if (number !== null) {
                const negative = number < 0;
                const digits = (negative ? -number : number).toString(radix).toUpperCase();
                return (negative ? "-" : "") + (radix === 16 ? "0x" : "0b") + digits;
            }
        }
        if (enumText) return String(enumText);
        return valueText !== null && valueText !== undefined ? String(valueText) : fmtNum(value);
    }
    function isComposite(item) {
        return !!(item && item.isComposite && (item.compositeLayout || item.runtimeLayout));
    }
    // Pointer fields of a scalar sample, kept beside its value.
    function pointerReading(sample) {
        return {
            ...(sample.isPointer || sample.pointerText ? { isPointer: true } : {}),
            pointerText: sample.pointerText,
            pointerInfo: sample.pointerInfo,
            pointerString: sample.pointerString
        };
    }
    // `stale` is true below a node the host held from an earlier sample (see runtimeSampleHold.js).
    function walkLeaves(node, path, visit, stale) {
        if (!node) return;
        stale = !!stale || !!node.stale;
        visit(path, node, stale);
        for (const member of node.members || [])
            walkLeaves(member, runtime.layoutMemberPath(path, member), visit, stale);
        for (const element of node.elements || []) walkLeaves(element, path + "[" + element.index + "]", visit, stale);
    }
    // Runs `run` at most once per `interval` ms; a call inside the interval runs once when it ends.
    function createThrottle(interval, run, clock = performance) {
        let timer = null;
        let due = -Infinity;
        function fire(now) {
            const late = timer !== null ? Math.max(0, now - due) : 0;
            if (timer !== null) clearTimeout(timer);
            timer = null;
            due = now + interval;
            run(late);
        }
        return {
            schedule() {
                // A visible webview can receive messages while its timeout is overdue.
                const now = clock.now();
                if (now >= due) fire(now);
                else if (timer === null) timer = setTimeout(() => fire(clock.now()), Math.ceil(due - now));
            },
            reset() {
                if (timer !== null) clearTimeout(timer);
                timer = null;
                due = -Infinity;
            }
        };
    }
    // Pointer targets last sampled per watch path. They are saved with the view so a reopened page still
    // names them, and belong to the ELF version they were sampled from: they show only while it is loaded.
    function createPointerMemory(version, save, saved) {
        let pointers = saved?.pointers && saved.version ? saved.pointers : Object.create(null);
        let pointersVersion = saved?.pointers && saved.version ? String(saved.version) : "";
        let timer = null;
        function reset(next) {
            pointers = Object.create(null);
            pointersVersion = next || "";
        }
        function remember(entries) {
            const current = version();
            if (!current) return;
            let changed = false;
            if (pointersVersion !== current) {
                reset(current);
                changed = true;
            }
            for (const [path, next] of Object.entries(entries)) {
                if (JSON.stringify(pointers[path]) !== JSON.stringify(next)) {
                    pointers[path] = next;
                    changed = true;
                }
            }
            if (!changed || timer !== null) return;
            timer = setTimeout(() => {
                timer = null;
                save();
            }, 2000);
        }
        return {
            // Snapshots sampled from another ELF never name targets in the loaded one.
            shown() {
                const current = version();
                return current && pointersVersion === current ? pointers : Object.create(null);
            },
            remember,
            rememberSample(sample) {
                if (!(sample.isPointer || sample.pointerText) || sample.value == null || sample.diagnostic) return;
                remember({
                    [sample.name]: {
                        value: sample.value,
                        ...(sample.valueText != null ? { valueText: sample.valueText } : {}),
                        ...(sample.pointerText ? { pointerText: sample.pointerText } : {}),
                        ...(sample.pointerInfo ? { pointerInfo: sample.pointerInfo } : {}),
                        ...(sample.pointerString ? { pointerString: sample.pointerString } : {})
                    }
                });
            },
            forget(name) {
                for (const path of Object.keys(pointers))
                    if (path === name || runtime.isDescendantPath(path, name)) delete pointers[path];
            },
            // Drops every remembered target but keeps the ELF version they belong to.
            clear() {
                reset(pointersVersion);
            },
            // Drops targets of an ELF that is no longer loaded; true when something was dropped.
            expire() {
                const current = version();
                if (!current || !pointersVersion || pointersVersion === current) return false;
                reset(current);
                return true;
            },
            saved() {
                return { pointers, version: pointersVersion };
            }
        };
    }

    // `page` supplies:
    //   t(key, params)              translation
    //   classes                     CSS classes: row, name, type, value (member rows); nest, head, arrow,
    //                               headName, headType, members (nested composites); note
    //   state                       the page state; read here: watch (list), symbols (ELF symbols by name),
    //                               version (loaded ELF), latest, latestText, latestEnum, latestPointer
    //                               (readings by name; a runtime watch reads as its sampled tree), and
    //                               expanded, rawMembers, arrayShown (saved with the view)
    //   radix(name)                 optional number base for `name`
    //   formatValue(name, node, radix) optional numeric display override (pointers keep their labels)
    //   savedPointers               { pointers, version } restored with the view
    //   displayName(path)           readable name for a path
    //   save()                      saves the view state
    //   rerender()                  redraws the watch list
    //   rerenderPicker()            redraws the variable picker
    //   post(message)               sends a message to the host
    //   copy(text)                  copies text through the host
    //   layoutExpansion()           the page's layout expansion UI
    //   sampleOpenTreesOnly         true when closed trees are not sampled at all
    //   requestPointerLayout(name)  asks for the runtime type graph a scalar pointer needs to expand
    //   togglePointee(entry)        adds or removes a pointee watch entry
    //   decorateLeaf(row, nameCell, { path, address, watchType, node }) → the row's first element
    //   scalarCell(cell, name)      registers the value cell of a scalar pointee watch
    function create(page) {
        const state = page.state;
        const classes = page.classes;
        const t = (key, params) => page.t(key, params);
        const radix = page.radix || (() => 10);

        const baseName = (path) => runtime.variableBaseName(String(path));
        const pointers = createPointerMemory(() => state.version, page.save, page.savedPointers);
        // Pointer metadata for a scalar watch; the layout walk runs once per render, not per refresh.
        let displayInfos = new WeakMap();
        // Value cells of composite members by path, runtime bodies by watch name, and the pointee
        // entries drawn inside their pointer rows or, without one, as stand-alone cards.
        let cells = Object.create(null);
        let bodies = Object.create(null);
        let valueBodies = Object.create(null);
        let placed = new Set();
        let fallback = new Set();
        let renderedScalars = new Set();
        const compositeBodies = new WeakMap();
        const foldedBodies = new WeakSet();
        const watchGroups = new Map();
        let runtimeExpansionsLoaded = false;
        let sentRuntimeExpansions = null;

        function element(tag, className) {
            const node = document.createElement(tag);
            if (className) node.className = className;
            return node;
        }
        function copyOnClick(cell) {
            cell.addEventListener("click", (event) => {
                event.stopPropagation();
                if (cell.textContent) page.copy(runtime.copyValueText(cell));
            });
        }
        function note(container, text, level = "info") {
            const node = runtime.renderVariableNotice(container, typeof text === "string" ? { text, level } : text, t);
            node.querySelector(".notice-text")?.classList.add(classes.note);
        }
        function layoutSymbol(path) {
            const name = runtime.variableBaseName(path);
            const symbol = state.symbols.get(name);
            return symbol?.compositeLayout ? symbol : state.watch.find((item) => item.name === name) || symbol;
        }
        function showRaw(path) {
            return !!state.rawMembers[baseName(path)];
        }

        function formatNode(node, name) {
            if (node?.functionEmpty) return t("lw.functionEmpty");
            if (node?.isPointer) return runtime.pointerLabel(node, t);
            if (node && page.formatValue) return page.formatValue(name, node, radix(name));
            return node ? fmtExact(node.value, node.valueText, node.enumText, radix(name)) : "—";
        }
        function resolveDisplayInfo(item) {
            if (item.isPointer || item.isReference) return item;
            const direct = state.symbols.get(item.name);
            if (direct?.isPointer) return direct;
            const symbol = layoutSymbol(item.name);
            if (!symbol?.compositeLayout) return item;
            const base = baseName(item.name);
            return (
                runtime
                    .displayLayoutLeaves(symbol, symbol.compositeLayout, base, symbol.address, {
                        showRaw: true,
                        includePointers: true
                    })
                    .find((leaf) => leaf.path === item.name) ||
                runtime
                    .displayLayoutLeaves(symbol, symbol.compositeLayout, base, symbol.address, {
                        showRaw: false,
                        includePointers: true,
                        targetPath: item.name.toLowerCase()
                    })
                    .find((leaf) => leaf.path === item.name || leaf.displayPath === item.name) ||
                item
            );
        }
        function displayInfo(item) {
            if (!displayInfos.has(item)) displayInfos.set(item, resolveDisplayInfo(item));
            return displayInfos.get(item);
        }
        function scalarDisplay(item) {
            const info = displayInfo(item);
            const value = state.latest[item.name];
            // Before the first sample a pointer shows the target it had when last sampled.
            const last = info.isPointer && value === undefined && pointers.shown()[item.name];
            if (last) return formatNode({ ...info, ...last, stale: true }, item.name);
            return formatNode(
                {
                    ...info,
                    ...state.latestPointer[item.name],
                    value,
                    valueText: state.latestText[item.name],
                    enumText: state.latestEnum[item.name]
                },
                item.name
            );
        }
        // A static layout row has no value until sampled; a pointer in it shows its last known target.
        function withLastPointer(node, path) {
            const last = node?.isPointer && node.value == null && !node.stale && pointers.shown()[path];
            return last && state.latest[baseName(path)] === undefined ? { ...node, ...last, stale: true } : node;
        }
        function renderRawMembersUi(container, node, name) {
            runtime.renderMemberVisibility(container, node, name, showRaw(name), t, () => {
                state.rawMembers[baseName(name)] = !showRaw(name);
                page.save();
                page.rerender();
                page.rerenderPicker();
            });
        }

        // Expansion needs the base symbol's runtime type graph. Composite watches load it with their
        // layout; a scalar pointer variable requests it once here and re-renders when it arrives.
        function pointerSymbol(path) {
            const symbol = state.symbols.get(baseName(path));
            if (runtime.runtimeGraph(symbol)) return symbol;
            const layout = layoutSymbol(path);
            if (!runtime.runtimeGraph(layout) && symbol?.hasRuntimeLayout && !symbol.layoutError)
                page.requestPointerLayout(symbol.name);
            return layout;
        }
        // Pointer rows expand in place. A pointee already present in the sampled tree toggles
        // locally; otherwise opening adds the read-only `<path>.value` watch, nested here.
        function pointerPointee(row, path, label, node, renderInline) {
            const host = element("div");
            host.variableNoticeParent = row;
            if (renderInline) {
                const toggle = runtime.renderPointerToggle(
                    row,
                    path,
                    !!state.expanded[path],
                    t,
                    () => {
                        const open = !state.expanded[path];
                        state.expanded[path] = open;
                        host.classList.toggle("open", open);
                        toggle.classList.toggle("open", open);
                        toggle.setAttribute("aria-expanded", String(open));
                        page.save();
                    },
                    page.displayName(path)
                );
                host.className = "pointer-pointee" + (state.expanded[path] ? " open" : "");
                renderInline(host);
                return host;
            }
            row.classList.add("pointer-row");
            const entry = node?.isPointer && runtime.pointerDerefEntry(path, pointerSymbol(path));
            if (!entry) return null;
            const item = state.watch.find((watched) => watched.name === entry.name);
            runtime.renderPointerToggle(row, path, !!item, t, () => page.togglePointee(entry), page.displayName(path));
            if (!item) return null;
            host.className = "pointer-pointee open";
            renderPointee(host, item, label);
            return host;
        }
        function renderPointee(host, item, label) {
            placed.add(item.name);
            if (isComposite(item)) {
                valueBodies[item.name] = host;
                bodies[item.name] = host;
                renderRuntimeBody(host, state.latest[item.name], item.name);
                return;
            }
            // A scalar target (`int *`, `char *` string preview, pointer to pointer) is one row.
            const row = element("div", classes.row);
            row.dataset.path = item.name;
            const name = element("span", classes.name);
            name.textContent = "*" + runtime.shortVariableName(label).replace(/^\./, "");
            name.title = page.displayName(item.name);
            name.setAttribute("aria-label", name.title);
            const type = element("span", classes.type);
            type.textContent = item.typeName || item.type || "";
            type.title = type.textContent;
            const value = element("span", classes.value);
            copyOnClick(value);
            page.scalarCell(value, item.name);
            const leaf = { path: item.name, address: item.address, watchType: item.type };
            row.append(page.decorateLeaf(row, name, leaf), type, value);
            host.appendChild(row);
            const nested = pointerPointee(row, item.name, name.textContent, displayInfo(item));
            if (nested) host.appendChild(nested);
            runtime.setValueCell(value, scalarDisplay(item));
        }

        function renderLeaf(container, label, typeName, path, watchType, address, node, renderInline, watched) {
            const row = element("div", classes.row);
            row.dataset.path = path;
            const name = element("span", classes.name);
            name.textContent = label;
            name.title = page.displayName(node?.displayPath || path, watched);
            name.setAttribute("aria-label", name.title);
            const type = element("span", classes.type);
            type.textContent = typeName || watchType || "";
            type.title = type.textContent;
            const value = element("span", classes.value);
            value.displayNode = node;
            value.summaryPath = node?.summaryPath;
            copyOnClick(value);
            if (watched) page.scalarCell(value, path);
            else cells[path] = value;
            row.append(page.decorateLeaf(row, name, { path, address, watchType, node }), type, value);
            container.appendChild(row);
            const host = node?.isPointer && pointerPointee(row, path, label, node, renderInline);
            if (host) container.appendChild(host);
            runtime.setValueCell(
                value,
                watched ? scalarDisplay(watched) : formatNode(withLastPointer(node, path), path)
            );
        }
        // Collapsible head and body of a nested composite; returns the body to render into.
        function nestShell(container, fieldName, typeName, path, displayPath = path, onOpen) {
            const wrap = element("div", classes.nest);
            const head = element("div", classes.head);
            const open = !!state.expanded[path];
            const arrow = element("span", classes.arrow + (open ? " open" : ""));
            arrow.textContent = "▶";
            const name = element("span", classes.headName);
            name.textContent = fieldName;
            name.title = page.displayName(displayPath);
            const type = element("span", classes.headType);
            type.textContent = typeName || "";
            type.title = type.textContent;
            head.append(arrow, name, type);
            const body = element("div", classes.members + (open ? " open" : ""));
            head.onclick = () => {
                const next = !state.expanded[path];
                state.expanded[path] = next;
                body.classList.toggle("open", next);
                arrow.classList.toggle("open", next);
                if (next) onOpen?.();
                page.save();
            };
            wrap.append(head, body);
            container.appendChild(wrap);
            return body;
        }

        function compositeTitle(item) {
            if (item.selectedMembers) return item.displayName;
            const base = baseName(item.name);
            if (base === item.name || runtime.isPointeeEntry(item)) return page.displayName(item.name, item);
            return branchTitle(base, item.name);
        }
        function compositeType(item) {
            return item.typeName || (item.runtimeSegments?.length ? "" : item.compositeLayout?.typeName) || "";
        }
        function branchTitle(base, path) {
            const { prefix } = runtime.variableNameParts(page.displayName(base));
            return prefix + runtime.relativeMemberParts(path, base).at(-1).replace(/^\./, "");
        }
        function compositeOpen(item) {
            return state.expanded[item.selectedMembers ? "\0" + item.name : item.name] ?? !!item.selectedMembers;
        }
        function toggleComposite(item, body) {
            const key = item.selectedMembers ? "\0" + item.name : item.name;
            const open = (state.expanded[key] = !compositeOpen(item));
            compositeBodies.get(body)?.(open);
            if (open && !item.selectedMembers) updateComposite(item.name);
            return open;
        }
        function forgetPaths(collections, names, groupName) {
            const hasOwner = (path) =>
                state.watch.some(
                    (item) =>
                        item.name === path ||
                        runtime.isDescendantPath(item.name, path) ||
                        (isComposite(item) && runtime.isDescendantPath(path, item.name))
                );
            for (const paths of collections)
                for (const path of Object.keys(paths)) {
                    const isGroup = path.startsWith("\0");
                    const clean = isGroup ? path.slice(1) : path;
                    const removed =
                        (isGroup && groupName && clean === groupName) ||
                        names.some((name) => clean === name || runtime.isDescendantPath(clean, name));
                    const orphaned =
                        paths === state.expanded &&
                        (isGroup
                            ? !state.watch.some((item) => runtime.isDescendantPath(item.name, clean))
                            : names.some((name) => runtime.isDescendantPath(name, clean)) && !hasOwner(clean));
                    if (removed || orphaned) delete paths[path];
                }
        }

        function renderSelectedLeaf(container, item, label) {
            const info = displayInfo(item);
            const typeName = info.typeName || item.type || t("lw.unknownType");
            renderLeaf(container, label, typeName, item.name, item.type, item.address, info, null, item);
        }
        function selectedMemberGroups(items, roots) {
            const metadata = new Map();
            const groups = new Map();
            const hasRoot = (path) =>
                roots.has(path) || [...roots].some((root) => runtime.isDescendantPath(path, root));
            for (const item of items) {
                const base = baseName(item.name);
                if (base === item.name || hasRoot(base) || hasRoot(item.name)) continue;
                if (!metadata.has(base)) {
                    const symbol = state.symbols.get(base);
                    const types = new Map();
                    const selection = symbol && runtime.runtimeSelection(symbol, state.latest[symbol.name]);
                    const leaves = symbol && selectionLeaves(symbol, selection, types);
                    const aliases = new Map((leaves || []).map((leaf) => [leaf.path, leaf.displayPath || leaf.path]));
                    metadata.set(base, { types, aliases });
                }
                const { types, aliases } = metadata.get(base);
                const path = aliases.get(item.name) || item.name;
                const parts = runtime.relativeMemberParts(path, base);
                if (parts.length < 2) continue;
                const key = base + parts[0];
                if (!groups.has(key)) groups.set(key, { base, types, entries: [] });
                groups.get(key).entries.push({ item, parts });
            }
            return groups.values();
        }
        function selectedMemberCard(group) {
            const { base, types, entries } = group;
            // The common branch is the card header. Its ancestors only identify it in the ELF.
            const [first] = entries;
            let depth = first.parts.length - 1;
            for (const { parts } of entries) {
                depth = Math.min(depth, parts.length - 1);
                for (let index = 0; index < depth; index++) {
                    if (parts[index] === first.parts[index]) continue;
                    depth = index;
                    break;
                }
            }
            const name = base + first.parts.slice(0, depth).join("");
            return {
                name,
                displayName: branchTitle(base, name),
                typeName: types.get(name) || t("lw.compositeType"),
                selectedMembers: new Set(entries.map(({ item }) => item.name)),
                group
            };
        }
        function renderSelectedMembers(body, card) {
            const { base, types, entries } = card.group;
            const bodies = new Map([[card.name, body]]);
            const depth = runtime.relativeMemberParts(card.name, base).length;
            for (const { item, parts } of entries) {
                if (isLeafChild(item.name)) continue;
                let path = card.name;
                let target = body;
                for (const part of parts.slice(depth, -1)) {
                    path += part;
                    if (!bodies.has(path))
                        bodies.set(path, nestShell(target, part.replace(/^\./, ""), types.get(path), path));
                    target = bodies.get(path);
                }
                renderedScalars.add(item.name);
                renderSelectedLeaf(target, item, parts.at(-1).replace(/^\./, ""));
            }
        }

        function renderWatchRows(container, { scalar, composite, decorate, dragKey }) {
            const items = state.watch.filter((item) => !runtime.isPointeeEntry(item));
            const roots = new Set(items.filter(isComposite).map((item) => item.name));
            const rows = new Map();
            const titles = new Map();
            const renderCard = (item, target) => {
                if (isComposite(item)) composite(item, target);
                else target.append(...scalar(item));
            };
            for (const item of items.filter(isComposite)) {
                const nodes = document.createDocumentFragment();
                renderCard(item, nodes);
                rows.set(item.name, nodes);
                titles.set(item.name, compositeTitle(item));
            }
            const scalars = items.filter((item) => !isComposite(item) && !isLeafChild(item.name));
            const groups = [...selectedMemberGroups(scalars, roots)];
            const grouped = new Set(groups.flatMap((group) => group.entries.map(({ item }) => item.name)));
            for (const item of scalars) {
                if (grouped.has(item.name)) continue;
                renderedScalars.add(item.name);
                const nodes = document.createDocumentFragment();
                renderCard(item, nodes);
                rows.set(item.name, nodes);
                titles.set(item.name, page.displayName(item.name, item));
            }
            // Selected member cards build their own body footer before rendering pointer rows inside them.
            for (const group of groups) {
                group.entries = group.entries.filter(({ item }) => !isLeafChild(item.name));
                if (!group.entries.length) continue;
                const card = selectedMemberCard(group);
                const anchor = group.entries[0].item.name;
                const holder = document.createDocumentFragment();
                composite(card, holder);
                holder.firstElementChild.dataset.watchGroup = card.name;
                watchGroups.set(anchor, card.selectedMembers);
                rows.set(anchor, holder);
                titles.set(anchor, card.displayName);
            }
            const fallbacks = document.createDocumentFragment();
            // The pointer rows above place their pointees first. Targets without a row stay stand-alone.
            for (const item of state.watch
                .filter(runtime.isPointeeEntry)
                .sort((a, b) => a.name.length - b.name.length)) {
                if (placed.has(item.name)) continue;
                fallback.add(item.name);
                renderCard(item, fallbacks);
            }
            for (const item of items) {
                const nodes = rows.get(item.name);
                if (!nodes || (!isComposite(item) && isLeafChild(item.name))) continue;
                decorate(nodes.firstElementChild, item.name, t(dragKey, { name: titles.get(item.name) }));
                container.append(nodes);
            }
            container.append(fallbacks);
        }
        function watchGroupContains(entry, anchor) {
            const members = watchGroups.get(anchor);
            return !!members && selectedWatchMember(entry, members);
        }
        function attachedWatchEntry(entry, name) {
            return runtime.isDescendantPath(entry.name, name) || watchGroupContains(entry, name);
        }
        function hasWatchedBase(name) {
            return state.watch.some((item) => baseName(item.name) === name);
        }
        function needsWatchRerender() {
            return (
                [...fallback].some((name) => placed.has(name)) ||
                state.watch.some(
                    (item) => !isComposite(item) && renderedScalars.has(item.name) && isLeafChild(item.name)
                )
            );
        }
        function selectedWatchMember(entry, members) {
            if (members.has(entry.name)) return true;
            if (!runtime.isPointeeEntry(entry)) return false;
            for (const name of members) if (runtime.isPointeeDescendant(entry, name)) return true;
            return false;
        }
        function hasDependentWatches(path) {
            return state.watch.some((item) => runtime.isDescendantPath(item.name, path));
        }
        function renderNested(container, fieldName, typeName, path, displayPath, draw) {
            let materialized = !!state.expanded[path] || hasDependentWatches(path);
            const body = nestShell(container, fieldName, typeName, path, displayPath, () => {
                if (materialized) return;
                materialized = true;
                runtime.resetVariableNotices(body, t, page.copy);
                draw(body, true);
                for (const item of state.watch)
                    if (isComposite(item) && runtime.isDescendantPath(path, item.name)) updateComposite(item.name);
            });
            runtime.createVariableNotices(body, t);
            draw(body, materialized);
        }
        function renderNest(container, layout, fieldName, path, baseAddr, offset, displayPath, typeName) {
            renderNested(container, fieldName, typeName || layout.typeName, path, displayPath, (body, showRows) =>
                renderLayout(body, layout, path, baseAddr, offset, null, displayPath, showRows)
            );
        }
        // `range` ({ start, end }) shows a chosen slice of a top-level array; without one the first
        // page is shown and can grow.
        function renderLayout(container, layout, path, baseAddr, offset, range, displayPath = path, showRows = true) {
            if (!layout) return;
            const raw = showRaw(path);
            const promoted = !raw && runtime.summaryRow(layout, path, offset);
            if (promoted) {
                renderSummary(container, promoted, baseAddr, path, layout.typeName, showRows);
                return;
            }
            const symbol = layoutSymbol(path);
            if (layout.kind === "struct" || layout.kind === "union" || layout.kind === "class") {
                const members = layout.members || [];
                for (const original of members) {
                    if (!runtime.memberVisible(original, raw)) continue;
                    const member = runtime.layoutBranch(symbol, original, runtime.layoutMemberPath(path, original));
                    const memberPath = runtime.layoutMemberPath(path, member);
                    const memberOffset = offset + (Number(member.offset) || 0);
                    const summary = !raw && runtime.summaryRow(member, memberPath, memberOffset);
                    if (summary) renderSummary(container, summary, baseAddr, member.name, member.typeName, showRows);
                    else if (member.unobservable)
                        page.layoutExpansion().render(
                            container,
                            { ...member, path: memberPath },
                            runtime.variableBaseName(path),
                            t
                        );
                    else if (member.compositeLayout && (!member.name || !showRows))
                        renderLayout(
                            container,
                            member.compositeLayout,
                            memberPath,
                            baseAddr,
                            memberOffset,
                            null,
                            member.name ? runtime.layoutMemberPath(displayPath, member) : displayPath,
                            showRows
                        );
                    else if (member.compositeLayout)
                        renderNest(
                            container,
                            member.compositeLayout,
                            member.name,
                            memberPath,
                            baseAddr,
                            memberOffset,
                            runtime.layoutMemberPath(displayPath, member)
                        );
                    else if (showRows && member.watchType)
                        renderLeaf(
                            container,
                            member.name,
                            member.typeName || member.watchType,
                            memberPath,
                            member.watchType,
                            baseAddr + memberOffset,
                            {
                                ...member,
                                ...(displayPath !== path
                                    ? { displayPath: runtime.layoutMemberPath(displayPath, member) }
                                    : {})
                            }
                        );
                }
                if (!members.length) note(container, t("lw.compositeNoLayout"), "warning");
            } else if (layout.kind === "array") {
                const elementType = layout.elementType || {};
                const total = Number(layout.totalElements) || 0;
                const size = Number(elementType.byteSize) || 0;
                let start = 0;
                let end = runtime.arrayShownCount(total, state.arrayShown[path]);
                if (range) {
                    start = Math.max(0, Number(range.start) || 0);
                    end = Math.min(total, Number.isNaN(Number(range.end)) ? total : Number(range.end));
                    end = Math.min(end, start + 256);
                }
                if (!elementType.watchType && !elementType.compositeLayout && !elementType.unobservable) {
                    note(container, t("lw.compositeNoLayout"), "warning");
                    return;
                }
                for (let i = start; i < end; i++) {
                    const elementPath = path + "[" + i + "]";
                    const elementOffset = offset + i * size;
                    const item = runtime.layoutBranch(symbol, elementType, elementPath);
                    if (item.unobservable)
                        page.layoutExpansion().render(
                            container,
                            { ...item, path: elementPath },
                            runtime.variableBaseName(path),
                            t
                        );
                    else if (item.compositeLayout && !showRows)
                        renderLayout(
                            container,
                            item.compositeLayout,
                            elementPath,
                            baseAddr,
                            elementOffset,
                            null,
                            displayPath + "[" + i + "]",
                            false
                        );
                    else if (item.compositeLayout)
                        renderNest(
                            container,
                            item.compositeLayout,
                            "[" + i + "]",
                            elementPath,
                            baseAddr,
                            elementOffset,
                            displayPath + "[" + i + "]"
                        );
                    else if (showRows)
                        renderLeaf(
                            container,
                            "[" + i + "]",
                            elementType.typeName || elementType.watchType,
                            elementPath,
                            elementType.watchType,
                            baseAddr + elementOffset,
                            { ...item, ...(displayPath !== path ? { displayPath: displayPath + "[" + i + "]" } : {}) }
                        );
                }
                // A chosen range stays as chosen; the default first page can grow.
                if (total > end && range) note(container, t("lw.arrayMore", { n: total - end }));
                else if (total > end)
                    runtime.renderArrayMore(
                        container,
                        total - end,
                        t,
                        (count) => {
                            state.arrayShown[path] = end + count;
                            page.save();
                            page.rerender();
                        },
                        path,
                        page.displayName(displayPath)
                    );
            }
        }
        function renderSummary(container, summary, baseAddr, label, typeName, showRows = true) {
            const node = {
                ...summary.node,
                displayPath: summary.displayPath,
                summaryPath: summary.displayPath,
                functionEmpty: summary.empty
            };
            const layout = node.compositeLayout || ((node.members || node.elements || node.kind === "array") && node);
            if (node.unobservable)
                page.layoutExpansion().render(container, { ...node, path: summary.path }, baseName(summary.path), t);
            else if (layout && !showRows)
                renderLayout(
                    container,
                    layout,
                    summary.path,
                    baseAddr,
                    summary.offset,
                    null,
                    summary.displayPath,
                    false
                );
            else if (layout)
                renderNest(
                    container,
                    layout,
                    label,
                    summary.path,
                    baseAddr,
                    summary.offset,
                    summary.displayPath,
                    typeName || layout.typeName
                );
            else if (showRows)
                renderLeaf(
                    container,
                    label,
                    typeName || node.typeName || node.watchType,
                    summary.path,
                    node.watchType || node.type,
                    node.address ?? baseAddr + summary.offset,
                    node
                );
        }
        // Nested structs and array elements get a collapsible head, as in static layouts; base
        // classes, anonymous members and a pointer's own target stay flat.
        function renderRuntimeTree(
            container,
            tree,
            path,
            label = "value",
            promoted = false,
            nest = false,
            showRows = true
        ) {
            if (!tree) return;
            const raw = showRaw(path);
            const summary = !promoted && !raw && runtime.summaryRow(tree, path);
            if (summary) {
                const target = { ...summary.node, displayPath: path, summaryPath: path, functionEmpty: summary.empty };
                if (showRows && (target.members || target.elements)) {
                    const wrap = element("div", classes.nest);
                    const head = element("button", classes.head + " summary-head");
                    head.type = "button";
                    head.textContent = label;
                    head.title = page.displayName(path);
                    const body = element("div", classes.members + (state.expanded[path] ? " open" : ""));
                    head.setAttribute("aria-expanded", String(!!state.expanded[path]));
                    head.onclick = () => {
                        const open = !state.expanded[path];
                        state.expanded[path] = open;
                        body.classList.toggle("open", open);
                        head.setAttribute("aria-expanded", String(open));
                        page.save();
                    };
                    renderRuntimeTree(body, target, summary.path, label, true);
                    wrap.append(head, body);
                    container.appendChild(wrap);
                } else renderRuntimeTree(container, target, summary.path, label, true, false, showRows);
                return;
            }
            const pointer = tree.isPointer || tree.valueText === "nullptr";
            const hasValue = Object.prototype.hasOwnProperty.call(tree, "value");
            if (showRows && nest && !pointer && !hasValue && (tree.members || tree.elements)) {
                renderNested(container, label, tree.typeName, path, tree.displayPath || path, (body, visible) =>
                    renderRuntimeTree(body, tree, path, label, promoted, false, visible)
                );
                return;
            }
            const renderMembers = (target) => {
                for (const member of tree.members || []) {
                    if (!runtime.memberVisible(member, raw)) continue;
                    const childPath = runtime.layoutMemberPath(path, member);
                    if (member.unobservable)
                        page.layoutExpansion().render(
                            target,
                            { ...member, path: childPath },
                            runtime.variableBaseName(path),
                            t
                        );
                    else
                        renderRuntimeTree(
                            target,
                            {
                                ...member,
                                ...(tree.displayPath
                                    ? { displayPath: runtime.layoutMemberPath(tree.displayPath, member) }
                                    : {})
                            },
                            childPath,
                            pointer && member.name === "value" ? "*" + label : member.name || "value",
                            false,
                            !!member.name &&
                                !member.isBase &&
                                !/^@base\d+$/.test(member.name) &&
                                !(pointer && member.name === "value"),
                            showRows
                        );
                }
                if (tree.collapsed) note(target, t("lw.runtimeCollapsed"));
            };
            // A closed pointer keeps its disclosure: opening it asks the host to read the target.
            const inline = pointer && (tree.members?.length || tree.collapsed) ? renderMembers : null;
            if (showRows && (pointer || hasValue))
                renderLeaf(
                    container,
                    label,
                    tree.typeName || tree.type || "",
                    path,
                    tree.type || (pointer ? "u32" : undefined),
                    tree.address,
                    { ...tree, ...(pointer ? { isPointer: true } : {}) },
                    inline
                );
            if (tree.members && (!inline || !showRows)) renderMembers(container);
            else if (tree.elements)
                for (const item of tree.elements)
                    renderRuntimeTree(
                        container,
                        {
                            ...item,
                            ...(tree.displayPath ? { displayPath: tree.displayPath + "[" + item.index + "]" } : {})
                        },
                        path + "[" + item.index + "]",
                        "[" + item.index + "]",
                        false,
                        true,
                        showRows
                    );
            if (tree.elements && tree.collapsed) note(container, t("lw.runtimeCollapsed"));
            if (tree.unobservable)
                page.layoutExpansion().render(container, { ...tree, path }, runtime.variableBaseName(path), t);
            else if (tree.unavailable)
                note(container, { title: page.displayName(path), ...runtime.unavailableNotice(tree, t) });
        }
        function renderRuntimeBody(body, sampled, name, showRows = true) {
            // Without a sample the type graph still yields the rows, so pointer rows keep their pointees.
            const tree =
                sampled ||
                (showRows &&
                    runtime.placeholderRuntimeTree(
                        state.watch.find((item) => item.name === name),
                        pointers.shown()
                    ));
            const shape = JSON.stringify([showRows, showRaw(name), !sampled, runtime.displayTreeShape(tree)]);
            if (body.dataset.runtimeShape === shape) return;
            for (const path of Object.keys(cells)) if (body.contains(cells[path])) delete cells[path];
            runtime.resetVariableNotices(body, t, page.copy);
            body.textContent = "";
            body.dataset.runtimeShape = shape;
            if (tree?.truncated) note(body, t("lw.layoutPartial"), "warning");
            const symbol = layoutSymbol(name);
            const rootLayout = symbol?.name === name ? symbol.compositeLayout : null;
            renderRawMembersUi(body, sampled || rootLayout || tree, name);
            renderRuntimeTree(body, tree, name, "value", false, false, showRows);
            if (rootLayout)
                for (const entry of runtime.displayUnavailableRows(rootLayout, name, 64, symbol, showRaw(name)))
                    page.layoutExpansion().render(body, entry, name, t);
            if (!sampled) note(body, t("lw.waitSamples"));
            runtime.finishVariableNotices(body);
        }
        // Fills the body of a composite watch card and returns the notices footer that follows it.
        function renderCompositeBody(body, item, range) {
            const footer = runtime.createVariableNotices(body, t, element("div"), page.copy, item.name);
            if (item.selectedMembers) {
                renderSelectedMembers(body, item);
                return footer;
            }
            const { name, compositeLayout: layout = {} } = item;
            const dependent = hasDependentWatches(name);
            valueBodies[name] = body;
            let materialized = false;
            function draw(showRows) {
                if (item.runtimeLayout) {
                    bodies[name] = body;
                    renderRuntimeBody(body, state.latest[name], name, showRows);
                } else {
                    runtime.resetVariableNotices(body, t, page.copy);
                    renderRawMembersUi(body, layout, name);
                    if (layout?.truncated) note(body, t("lw.layoutPartial"), "warning");
                    renderLayout(body, layout, name, Number(item.address) >>> 0, 0, range || null, name, showRows);
                }
                materialized ||= showRows;
            }
            if (!compositeOpen(item) && !dependent) foldedBodies.add(body);
            draw(!foldedBodies.has(body));
            compositeBodies.set(body, (open) => {
                if (dependent) return;
                if (!open) foldedBodies.add(body);
                else {
                    foldedBodies.delete(body);
                    if (!materialized || item.runtimeLayout) draw(true);
                }
            });
            return footer;
        }
        function updateComposite(name) {
            const tree = state.latest[name];
            if (!tree || foldedBodies.has(valueBodies[name])) return;
            const nodes = new Map();
            const held = new Set();
            walkLeaves(tree, name, (path, node, stale) => {
                nodes.set(path, node);
                if (stale) held.add(path);
            });
            nodes.forEach((node, path) => {
                const cell = cells[path];
                if (!cell) return;
                const summary = cell.summaryPath && runtime.summaryRow(nodes.get(cell.summaryPath), cell.summaryPath);
                runtime.setValueCell(
                    cell,
                    formatNode(
                        { ...cell.displayNode, ...node, ...(summary ? { functionEmpty: summary.empty } : {}) },
                        path
                    )
                );
                if (held.has(path)) runtime.markValueHeld(cell, t);
            });
        }
        // A new sample of a runtime watch, already stored as its reading: remembers its pointer
        // targets and redraws its body when one is shown.
        function treeSampled(name, tree) {
            pointers.remember(runtime.pointerSnapshots(tree, name));
            const body = bodies[name];
            if (body) renderRuntimeBody(body, tree, name, !foldedBodies.has(body));
        }
        // A member watch shown by its composite's tree, or an expanded pointee's, instead of its own row.
        function isLeafChild(name) {
            if (!cells[name]) return false;
            const rootName = baseName(name);
            if (rootName === name) return false;
            const watched = state.watch.find((item) => item.name === name);
            if (runtime.isPointeeEntry(watched)) return false;
            return state.watch.some(
                (item) =>
                    isComposite(item) &&
                    runtime.isDescendantPath(name, item.name) &&
                    !(item.runtimeLayout && watched?.layoutExpanded)
            );
        }
        function collectLeaves(layout, name, baseAddr, options = {}) {
            return runtime.displayLayoutLeaves(layoutSymbol(name), layout, name, baseAddr, options);
        }
        function selectionLeaves(symbol, runtimeSelected, branchTypes) {
            const showRawMembers = showRaw(symbol.name);
            const namedBranches = branchTypes && new Set();
            const onBranch =
                branchTypes &&
                ((path, typeName, kind) => {
                    if (namedBranches.has(path)) return;
                    if (typeName) namedBranches.add(path);
                    if (typeName || !branchTypes.has(path))
                        branchTypes.set(path, typeName || t(kind === "array" ? "lw.arrayType" : "lw.compositeType"));
                });
            const statics = collectLeaves(symbol.compositeLayout, symbol.name, symbol.address, {
                showRaw: showRawMembers,
                includePointers: true,
                onBranch
            });
            if (!runtimeSelected) return statics.filter((leaf) => !leaf.isReference);
            const visible = runtime.displayRuntimeSelection(
                symbol,
                state.latest[symbol.name],
                showRawMembers,
                page.sampleOpenTreesOnly === true,
                onBranch
            );
            if (!visible) return statics.filter((leaf) => !leaf.isReference);
            const entries = visible.entries;
            const listed = new Set(entries.map((leaf) => leaf.path));
            const references = runtime.runtimeContainsReference(runtime.runtimeGraph(symbol));
            return entries.concat(
                statics.filter(
                    (leaf) =>
                        !leaf.isReference &&
                        !listed.has(leaf.path) &&
                        !(leaf.displayPath && listed.has(leaf.displayPath)) &&
                        (leaf.layoutExpanded || references)
                )
            );
        }
        // A stand-alone pointee card that is folded, or a watch drawn inside a closed root's tree.
        function closedEntry(item) {
            if (item.runtimeLeaf) return false;
            if (fallback.has(item.name)) return isComposite(item) && !state.expanded[item.name];
            const rootName = baseName(item.name);
            if (rootName === item.name || state.expanded[rootName]) return false;
            if (!state.watch.some((entry) => entry.name === rootName && isComposite(entry))) return false;
            return placed.has(item.name) || isLeafChild(item.name);
        }
        // Static composites and hidden entries join the opened paths; no root path means "do not sample".
        function addClosedEntries(paths) {
            for (const item of state.watch) {
                const closed = closedEntry(item);
                const staticTree = isComposite(item) && !item.runtimeLayout;
                if (closed && item.name in paths) paths[item.name] = [];
                else if ((!closed && !staticTree) || Object.keys(paths).length >= 256) continue;
                else paths[item.name] = !closed && state.expanded[item.name] ? [""] : [];
            }
        }
        // Opened paths of each runtime object (pointer target, STL container), relative to its watch
        // name. While "sample expanded pointer parts only" is on, the host reads just these parts.
        // Nothing is sent before the host's watch list arrives, so a fresh view cannot clear them.
        function syncRuntimeExpansions() {
            if (!runtimeExpansionsLoaded) return;
            const value = runtime.runtimeExpansionPaths(state.watch, state.expanded, placed);
            if (page.sampleOpenTreesOnly) addClosedEntries(value);
            const key = JSON.stringify(value);
            if (key === sentRuntimeExpansions) return;
            sentRuntimeExpansions = key;
            page.post({ type: "saveRuntimeExpansions", expansions: value });
        }

        return {
            pointers,
            formatNode,
            displayInfo,
            scalarDisplay,
            layoutSymbol,
            showRaw,
            note,
            renderRawMembersUi,
            pointerPointee,
            renderLayout,
            renderCompositeBody,
            compositeTitle,
            compositeType,
            compositeOpen,
            toggleComposite,
            forgetPaths,
            updateComposite,
            treeSampled,
            isLeafChild,
            needsWatchRerender,
            renderWatchRows,
            watchGroupContains,
            attachedWatchEntry,
            hasWatchedBase,
            selectedWatchMember,
            collectLeaves,
            selectionLeaves,
            syncRuntimeExpansions,
            runtimeExpansionsReady() {
                runtimeExpansionsLoaded = true;
            },
            // Starts a redraw of the watch list.
            reset() {
                displayInfos = new WeakMap();
                cells = Object.create(null);
                bodies = Object.create(null);
                valueBodies = Object.create(null);
                placed = new Set();
                fallback = new Set();
                renderedScalars = new Set();
                watchGroups.clear();
            },
            get cells() {
                return cells;
            },
            get bodies() {
                return bodies;
            },
            get placed() {
                return placed;
            },
            get fallback() {
                return fallback;
            }
        };
    }

    return { fmtNum, fmtExact, isComposite, pointerReading, walkLeaves, createThrottle, create };
});
