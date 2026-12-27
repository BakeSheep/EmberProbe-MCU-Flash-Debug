"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports)
        module.exports = factory(require("../symbolPicker"), require("../runtime"));
    else root.EmberProbeImportDialog = factory(root.EmberProbeSymbolPicker, root.EmberProbeRuntime);
})(globalThis, function (EmberProbeSymbolPicker, EmberProbeRuntime) {
    function create({
        $,
        t,
        state,
        saved,
        valueTree,
        displayNameFor,
        fmtAddr,
        defType,
        addSymbol,
        addLeafWatch,
        hidePointerCurve,
        renderVars,
        saveWatch,
        saveUi,
        renderElfDiagnostics,
        impLayoutPending,
        post,
        canRequestLayout,
        language,
        layoutExpansion,
        typesReady
    }) {
        let wantImportOpen = false;
        let impUserOnly = !!(saved && saved.impUserVarsOnly);
        var impHead = document.createElement("div");
        impHead.className = "imp-head";
        impHead.setAttribute("aria-hidden", "true");
        ["", "common.variable", "common.type", "common.address", "common.size"].forEach(function (key) {
            var cell = document.createElement("span");
            if (key) {
                cell.setAttribute("data-i18n", key);
                cell.textContent = t(key);
            }
            impHead.appendChild(cell);
        });
        $("impList").parentNode.insertBefore(impHead, $("impList"));
        function showArraySelectDialog(sym, cb) {
            var lay = sym.compositeLayout || {},
                total = Number(lay.totalElements) || 0;
            var ov = document.createElement("div");
            ov.className = "array-overlay";
            var panel = document.createElement("div");
            panel.className = "array-panel";
            var h = document.createElement("h4");
            h.textContent = t("lw.arraySelectTitle") + " \u00b7 " + displayNameFor(sym) + "[" + total + "]";
            panel.appendChild(h);
            function opt(mode, label, extra) {
                var l = document.createElement("label");
                l.className = "opt";
                var r = document.createElement("input");
                r.type = "radio";
                r.name = "arrmode";
                r.value = mode;
                if (mode === "all") r.checked = true;
                var sp = document.createElement("span");
                sp.textContent = label;
                l.append(r, sp);
                if (extra) l.appendChild(extra);
                panel.appendChild(l);
                return r;
            }
            opt("all", t("lw.arrayAll"));
            var rw = document.createElement("span");
            var s0 = document.createElement("input");
            s0.type = "number";
            s0.min = "0";
            s0.value = "0";
            var s1 = document.createElement("input");
            s1.type = "number";
            s1.min = "0";
            s1.value = String(Math.min(total, 16));
            rw.append(document.createTextNode(t("lw.arrayStart")), s0, document.createTextNode(t("lw.arrayEnd")), s1);
            opt("range", t("lw.arrayRange"), rw);
            var iw = document.createElement("span");
            var si = document.createElement("input");
            si.type = "number";
            si.min = "0";
            si.value = "0";
            iw.append(document.createTextNode(t("lw.arrayIndex")), si);
            opt("single", t("lw.arraySingle"), iw);
            var right = document.createElement("div");
            right.className = "right";
            var cancel = document.createElement("button");
            cancel.className = "secondary";
            cancel.textContent = t("lw.cancel");
            var ok = document.createElement("button");
            ok.textContent = t("lw.arrayApply");
            right.append(cancel, ok);
            panel.appendChild(right);
            ov.appendChild(panel);
            document.body.appendChild(ov);
            var close = function () {
                ov.remove();
            };
            cancel.onclick = close;
            ov.onclick = function (e) {
                if (e.target === ov) close();
            };
            ok.onclick = function () {
                var sel = panel.querySelector("input[name=arrmode]:checked");
                var mode = sel ? sel.value : "all";
                var disp = null;
                if (mode === "range") {
                    var a = Math.max(0, parseInt(s0.value, 10) || 0),
                        b = parseInt(s1.value, 10);
                    if (isNaN(b)) b = total;
                    disp = { start: a, end: Math.max(a, b) };
                } else if (mode === "single") {
                    var ix = Math.max(0, parseInt(si.value, 10) || 0);
                    disp = { start: ix, end: ix + 1 };
                }
                close();
                cb(disp);
            };
        }
        const isOpen = () => !$("overlay").classList.contains("hidden");
        const importPicker = EmberProbeSymbolPicker.create({
            t: (key, params) => t(key, params),
            state,
            valueTree,
            layoutExpansion: layoutExpansion,
            displayName: (item) => displayNameFor(item),
            symbols: () => state.allSymbols,
            userOnly: () => impUserOnly,
            expanded: () => state.importExpanded,
            language: language,
            pending: impLayoutPending,
            typesReady: typesReady,
            post: canRequestLayout && post,
            active: isOpen,
            childrenClass: "imp-children",
            arrowClass: "imp-arrow",
            branchStyle: { rowClass: "imp-row", nameWrapClass: "imp-name-wrap", nameClass: "imp-name" }
        });
        function applyImportUserOnly() {
            const button = $("impUserOnly");
            button.classList.toggle("secondary", !impUserOnly);
            button.setAttribute("aria-pressed", String(impUserOnly));
        }
        function importCell(className, text) {
            var cell = document.createElement("span");
            cell.className = className;
            cell.textContent = text;
            if (text) cell.title = text;
            return cell;
        }
        function importCheckbox(symbol, checked) {
            var cb = document.createElement("input");
            cb.type = "checkbox";
            cb.dataset.symbolName = symbol.name;
            cb.setAttribute("aria-label", displayNameFor(symbol));
            cb.checked = checked;
            return cb;
        }
        function importCompositeRow(s, arrow, checked) {
            var row = document.createElement("div");
            row.className = "imp-row";
            var cb = importCheckbox(s, checked);
            cb.title = t("lw.compositeExpandable");
            var nmWrap = document.createElement("span");
            nmWrap.className = "imp-name-wrap";
            var nm = importCell("imp-name", "");
            EmberProbeRuntime.renderSymbolName(nm, displayNameFor(s), s);
            nmWrap.append(arrow, nm);
            row.append(
                cb,
                nmWrap,
                importCell("ty", s.typeName || t("lw.unknownType")),
                importCell("address", fmtAddr(s.address)),
                importCell("size", s.size + "B")
            );
            nm.onclick = () => arrow.click();
            return row;
        }
        function importBranchControls(leaves, path, typeName, composite, checked) {
            const checkbox = document.createElement("input");
            checkbox.type = "checkbox";
            checkbox.className = "imp-branch-checkbox";
            checkbox.memberEntries = leaves;
            checkbox.disabled = !leaves.length;
            checkbox.title = t("lw.selectBranchMembers", { name: path, n: leaves.length });
            checkbox.setAttribute("aria-label", checkbox.title);
            EmberProbeSymbolPicker.updateBranchCheckbox(checkbox, checked);
            const type = importCell("ty", typeName);
            return {
                selection: checkbox,
                columns: [type, importCell("address", composite ? fmtAddr(composite.address) : "")]
            };
        }
        function importLeafRow(lf, checked) {
            var lr = document.createElement("label");
            lr.className = "imp-row leaf";
            var lcb = document.createElement("input");
            lcb.type = "checkbox";
            lcb.dataset.leafPath = lf.path;
            lcb.checked = checked;
            lcb.leafEntry = lf;
            var ln = importCell("imp-leaf-name", lf.label);
            ln.title = displayNameFor(lf.runtimeLayout ? lf : { name: lf.displayPath || lf.path });
            lcb.setAttribute("aria-label", ln.title);
            var wrap = importCell("imp-name-wrap", "");
            wrap.append(lcb, ln);
            lr.append(
                wrap,
                importCell(
                    "ty",
                    (lf.isPointer || lf.isReference ? lf.typeName : lf.type) ||
                        (lf.isComposite ? t("lw.compositeType") : "")
                ),
                importCell("address", fmtAddr(lf.address))
            );
            return lr;
        }
        function importScalarRow(s, checked) {
            var noLayout = !!(s.isComposite && !s.compositeLayout && !s.runtimeLayout);
            var row = document.createElement("label");
            row.className = "imp-row";
            if (noLayout) row.title = s.unsupportedReason || t("lw.compositeNoLayout");
            var cb = importCheckbox(s, checked);
            cb.disabled = noLayout;
            var nm = importCell("imp-name", "");
            EmberProbeRuntime.renderSymbolName(nm, displayNameFor(s), s);
            row.append(
                cb,
                nm,
                importCell("ty", s.typeName || s.watchType || defType(s.size)),
                importCell("address", fmtAddr(s.address)),
                importCell("size", s.size + "B")
            );
            return row;
        }
        function importChecked() {
            let source, count, watched;
            return (name) => {
                if (state.importPicks.has(name)) return !!state.importPicks.get(name);
                if (source !== state.watch || count !== state.watch.length) {
                    source = state.watch;
                    count = source.length;
                    watched = new Set(source.map((item) => item.name));
                }
                return watched.has(name);
            };
        }
        function renderImport() {
            if (importPicker.deferRender(renderImport)) return;
            renderElfDiagnostics();
            const checked = importChecked();
            const result = importPicker.render($("impList"), $("impFilter").value.trim().toLowerCase(), {
                composite: (s, arrow) => importCompositeRow(s, arrow, checked(s.name)),
                branchControls: (leaves, path, type, item) => importBranchControls(leaves, path, type, item, checked),
                leaf: (lf) => importLeafRow(lf, checked(lf.path)),
                scalar: (s) => importScalarRow(s, checked(s.name))
            });
            $("impCount").textContent =
                (impUserOnly
                    ? t("sb.filteredCount", { shown: result.pool.length, total: state.allSymbols.length })
                    : t("lw.totalVars", { n: state.allSymbols.length })) +
                (result.matching.length > result.list.length ? t("lw.showingFirst", { n: result.list.length }) : "");
        }
        function openImport() {
            state.importPicks.clear();
            importPicker.clearRows();
            $("impFilter").value = "";
            renderImport();
            $("overlay").classList.remove("hidden");
        }
        function hideImport() {
            $("overlay").classList.add("hidden");
            importPicker.cancelSearch();
        }
        function importSelected() {
            let changed = false;
            for (const [name, entry] of state.importPicks) {
                if (entry === true) addSymbol(state.symbols.get(name));
                else if (entry?.runtimeLayout) addSymbol(entry, true);
                else if (entry && addLeafWatch(name, entry.address, entry.type, entry)) {
                    hidePointerCurve({ ...entry, name });
                    changed = true;
                }
            }
            if (changed) {
                renderVars();
                saveWatch();
                saveUi();
                state.dirty = true;
            }
            hideImport();
        }
        $("import").onclick = function () {
            wantImportOpen = true;
            post({ type: "importVariables", version: state.version });
        };
        applyImportUserOnly();
        $("impFilter").oninput = renderImport;
        $("impList").addEventListener("change", function (e) {
            EmberProbeSymbolPicker.rememberCheckboxSelection(
                $("impList"),
                e.target,
                state.importPicks,
                importChecked()
            );
        });
        $("impFilterClear").onclick = function () {
            $("impFilter").value = "";
            renderImport();
            $("impFilter").focus();
        };
        $("impUserOnly").onclick = function () {
            impUserOnly = !impUserOnly;
            applyImportUserOnly();
            saveUi();
            renderImport();
        };
        $("impCancel").onclick = hideImport;
        $("impAdd").onclick = importSelected;
        return {
            importPicker,
            openImport,
            hideImport,
            isOpen,
            updateSelections() {
                if (isOpen()) EmberProbeSymbolPicker.updateCheckboxSelections($("impList"), importChecked());
            },
            sampleFilter() {
                const searching = !!$("impFilter").value.trim();
                const visible = isOpen();
                return (name) => visible && (state.importExpanded[name] || searching);
            },
            renderImport,
            showArraySelectDialog,

            get userOnly() {
                return impUserOnly;
            },
            openIfRequested() {
                if (!wantImportOpen) return false;
                wantImportOpen = false;
                openImport();
                return true;
            }
        };
    }
    return { create };
});
