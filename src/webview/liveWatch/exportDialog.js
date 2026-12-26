"use strict";
// Time and spectrum exports share the series picker. Time data comes from the archive,
// while the FFT controller captures a frame as soon as the user opens the dialog.
(function (root, factory) {
    const commonJs = typeof module === "object" && module.exports;
    const exportDialog = factory(
        commonJs ? require("../cardReorder") : root.EmberProbeCardReorder,
        commonJs ? require("../pageZoom") : root.EmberProbePageZoom,
        commonJs ? require("./fftCsv") : root.EmberProbeFftCsv
    );
    if (commonJs) module.exports = exportDialog;
    else root.EmberProbeExportDialog = exportDialog;
})(typeof globalThis === "object" ? globalThis : this, function (cardReorder, pageZoom, fftCsv) {
    // The host archives separate type interpretations as "name [type]". Keep that key for export, but present its
    // variable name and sampled type in their own columns.
    function candidate(name, info, page) {
        const archivedType = / \[([ui](?:8|16|32|64)|f32|f64)\]$/.exec(name),
            variableName = archivedType ? name.slice(0, -archivedType[0].length) : name;
        let displayName =
            info.displayNames &&
            Object.prototype.hasOwnProperty.call(info.displayNames, name) &&
            typeof info.displayNames[name] === "string" &&
            info.displayNames[name];
        if (archivedType && displayName && displayName.endsWith(archivedType[0])) {
            displayName = displayName.slice(0, -archivedType[0].length);
        }
        const item =
            page.state.watch.find(function (entry) {
                return entry.name === variableName;
            }) || page.state.symbols.get(variableName);
        return {
            name: name,
            displayName: displayName && displayName !== variableName ? displayName : page.displayName(variableName),
            type: archivedType ? archivedType[1] : item && (item.typeName || item.type || item.watchType)
        };
    }

    // page: { $, t, state, post, noticeArea, spectrumSnapshot(), displayName(name), formatElapsed(ms), historyRevision(),
    // clearPending() }
    function create(page) {
        const { $, t } = page;
        const overlay = $("exportOverlay");
        let candidates = [],
            spectrum = null,
            timelineStart = 0,
            timelineEnd = 0,
            previousFocus = null,
            background = [],
            drag = null;
        function notice(key) {
            const area = page.noticeArea("exportWarn");
            if (key) area?.set("export", { level: "warning", text: { key }, dismissible: false });
            else area?.clear("export");
        }
        function selected() {
            const picked = [];
            $("exportSeries")
                .querySelectorAll("input[type=checkbox]:checked")
                .forEach(function (cb) {
                    const item = candidates[Number(cb.dataset.index)];
                    if (item) picked.push(item);
                });
            return picked;
        }
        function setSelection(invert) {
            if (!candidates.length) return;
            endDrag();
            $("exportSeries")
                .querySelectorAll("input[type=checkbox]")
                .forEach(function (cb) {
                    if (cb.closest("tr").hidden) return;
                    cb.checked = invert ? !cb.checked : true;
                });
        }
        function filter() {
            endDrag();
            const query = $("exportSearch").value.trim().toLowerCase();
            $("exportSeries")
                .querySelectorAll("tbody tr")
                .forEach(function (row) {
                    const item = candidates[Number(row.querySelector("input").dataset.index)];
                    row.hidden =
                        !item.displayName.toLowerCase().includes(query) && !item.name.toLowerCase().includes(query);
                });
            $("exportSeries").scrollTop = 0;
        }
        function updateTimeline(changed) {
            const from = $("exportFromRange"),
                to = $("exportToRange"),
                span = Math.max(1, Math.ceil(timelineEnd - timelineStart));
            let a = Number(from.value),
                b = Number(to.value);
            if (a > b) {
                if (changed === "from") {
                    b = a;
                    to.value = String(b);
                } else {
                    a = b;
                    from.value = String(a);
                }
            }
            $("exportRangeFill").style.left = (a / span) * 100 + "%";
            $("exportRangeFill").style.width = ((b - a) / span) * 100 + "%";
            $("exportSelection").textContent = t("lw.exportSelectedRange", {
                from: page.formatElapsed(a),
                to: page.formatElapsed(b)
            });
        }
        function setupTimeline(first, last) {
            timelineStart = first;
            timelineEnd = Math.max(first, last);
            const span = Math.max(1, Math.ceil(timelineEnd - timelineStart)),
                from = $("exportFromRange"),
                to = $("exportToRange");
            from.min = to.min = "0";
            from.max = to.max = String(span);
            from.value = "0";
            to.value = String(span);
            $("exportAxisStart").textContent = "00:00";
            $("exportAxisEnd").textContent = page.formatElapsed(span);
            updateTimeline();
        }
        function range() {
            const a = Number($("exportFromRange").value),
                b = Number($("exportToRange").value),
                from = Math.min(timelineEnd, timelineStart + a),
                to = Math.min(timelineEnd, timelineStart + b);
            if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return null;
            if (a === 0 && b === Number($("exportToRange").max)) return {};
            return { from: from, to: to };
        }
        function endDrag(event) {
            const current = drag;
            if (!current || (event && event.pointerId !== current.pointerId)) return;
            drag = null;
            cancelAnimationFrame(current.frame);
            current.marquee.remove();
            if (current.box.hasPointerCapture?.(current.pointerId))
                current.box.releasePointerCapture(current.pointerId);
            if (event && event.type === "pointerup" && !current.moved && current.checkbox) {
                current.checkbox.checked = !current.checkbox.checked;
            }
        }
        function updateDrag() {
            if (!drag || !drag.moved) return;
            const box = drag.box,
                rect = pageZoom.rect(box),
                left = rect.left + box.clientLeft,
                top = rect.top + box.clientTop,
                headerHeight = pageZoom.rect(box.querySelector("thead")).height,
                x = Math.max(0, Math.min(box.clientWidth, drag.clientX - left)) + box.scrollLeft,
                y = Math.max(headerHeight, Math.min(box.clientHeight, drag.clientY - top)) + box.scrollTop,
                x1 = Math.min(drag.x, x),
                x2 = Math.max(drag.x, x),
                y1 = Math.min(drag.y, y),
                y2 = Math.max(drag.y, y);
            drag.marquee.hidden = false;
            Object.assign(drag.marquee.style, {
                left: x1 + "px",
                top: y1 + "px",
                width: x2 - x1 + "px",
                height: y2 - y1 + "px"
            });
            drag.rows.forEach(function (row) {
                const hit = row.left <= x2 && row.right >= x1 && row.top <= y2 && row.bottom >= y1;
                row.checkbox.checked = hit ? !row.checked : row.checked;
            });
        }
        // Holding the marquee near the top or bottom edge scrolls the list, faster closer to the edge.
        function scrollDrag(now) {
            if (!drag || !drag.moved) return;
            const box = drag.box,
                rect = pageZoom.rect(box),
                top = rect.top + box.clientTop + pageZoom.rect(box.querySelector("thead")).height,
                bottom = rect.top + box.clientTop + box.clientHeight,
                edge = Math.min(28, (bottom - top) / 3),
                speed =
                    drag.clientY < top + edge
                        ? -Math.min(1, (top + edge - drag.clientY) / edge)
                        : drag.clientY > bottom - edge
                          ? Math.min(1, (drag.clientY - bottom + edge) / edge)
                          : 0;
            box.scrollTop += speed * Math.min(32, now - drag.lastFrame) * 0.5;
            drag.lastFrame = now;
            updateDrag();
            drag.frame = requestAnimationFrame(scrollDrag);
        }
        function beginDrag(event) {
            if (event.button !== 0 || drag || !candidates.length) return;
            const box = $("exportSeries"),
                rect = pageZoom.rect(box),
                left = rect.left + box.clientLeft,
                top = rect.top + box.clientTop;
            if (
                event.target.closest("thead") ||
                pageZoom.coordinate(event.clientX, document) >= left + box.clientWidth ||
                pageZoom.coordinate(event.clientY, document) >= top + box.clientHeight
            )
                return;
            event.preventDefault();
            const row = event.target.closest("tbody tr"),
                marquee = document.createElement("div");
            marquee.className = "export-marquee";
            marquee.hidden = true;
            box.appendChild(marquee);
            drag = {
                box: box,
                pointerId: event.pointerId,
                pointerType: event.pointerType,
                checkbox: row && row.querySelector("input"),
                x: pageZoom.coordinate(event.clientX, document) - left + box.scrollLeft,
                y: pageZoom.coordinate(event.clientY, document) - top + box.scrollTop,
                clientX: pageZoom.coordinate(event.clientX, document),
                clientY: pageZoom.coordinate(event.clientY, document),
                startX: pageZoom.coordinate(event.clientX, document),
                startY: pageZoom.coordinate(event.clientY, document),
                moved: false,
                marquee: marquee,
                frame: 0,
                lastFrame: performance.now(),
                rows: Array.from(box.querySelectorAll("tbody tr:not([hidden])"), function (entry) {
                    const bounds = pageZoom.rect(entry),
                        checkbox = entry.querySelector("input");
                    return {
                        checkbox: checkbox,
                        checked: checkbox.checked,
                        left: bounds.left - left + box.scrollLeft,
                        right: bounds.right - left + box.scrollLeft,
                        top: bounds.top - top + box.scrollTop,
                        bottom: bounds.bottom - top + box.scrollTop
                    };
                })
            };
            box.setPointerCapture?.(event.pointerId);
        }
        function moveDrag(event) {
            if (!drag || !cardReorder.samePointer(event, drag)) return;
            if (!(event.buttons & 1)) {
                endDrag(event);
                return;
            }
            drag.clientX = pageZoom.coordinate(event.clientX, document);
            drag.clientY = pageZoom.coordinate(event.clientY, document);
            if (
                !drag.moved &&
                Math.hypot(
                    pageZoom.coordinate(event.clientX, document) - drag.startX,
                    pageZoom.coordinate(event.clientY, document) - drag.startY
                ) >= 4
            ) {
                drag.moved = true;
                drag.lastFrame = performance.now();
                drag.frame = requestAnimationFrame(scrollDrag);
            }
            updateDrag();
        }
        function hide() {
            endDrag();
            spectrum = null;
            candidates = [];
            overlay.classList.add("hidden");
            for (const element of background) element.removeAttribute("inert");
            background = [];
            if (previousFocus?.isConnected) previousFocus.focus();
            previousFocus = null;
            notice(null);
        }
        function showOverlay() {
            if (overlay.classList.contains("hidden")) {
                previousFocus = document.activeElement;
                background = [...document.body.children].filter(
                    (item) => item !== overlay && !item.hasAttribute("inert")
                );
                for (const element of background) element.setAttribute("inert", "");
                overlay.classList.remove("hidden");
            }
            $("exportFileName").focus();
        }
        // Ask the host for the archived series; its reply opens the dialog through `show`.
        function open() {
            if (page.clearPending()) return;
            page.post({ type: "samplingArchiveInfo", openExport: true, historyRevision: page.historyRevision() });
        }
        function defaultFileName() {
            const stamp = new Date(),
                pad = function (n) {
                    return String(n).padStart(2, "0");
                };
            return (
                (spectrum ? "emberprobe-fft-" : "emberprobe-live-") +
                stamp.getFullYear() +
                pad(stamp.getMonth() + 1) +
                pad(stamp.getDate()) +
                "-" +
                pad(stamp.getHours()) +
                pad(stamp.getMinutes()) +
                pad(stamp.getSeconds())
            );
        }
        function setup(frame) {
            endDrag();
            spectrum = frame;
            const title = $("exportTitle");
            title.dataset.i18n = frame ? "lw.fftExportTitle" : "lw.exportTitle";
            title.textContent = t(title.dataset.i18n);
            $("exportCustom").hidden = !!frame;
            $("exportSpectrum").hidden = !frame;
            $("exportFocus").hidden = !frame || frame.series.length < 2;
            $("exportFileName").value = "";
            $("exportFileName").placeholder = defaultFileName();
            $("exportSearch").value = "";
        }
        function openSpectrum() {
            if (page.clearPending()) return;
            const frame = page.spectrumSnapshot();
            if (!frame) return;
            setup(frame);
            const hold = $("exportHold");
            hold.checked = frame.series.some((s) => s.hold);
            hold.disabled = !hold.checked;
            $("exportParameters").checked = true;
            $("exportUnit").value = frame.unit;
            $("exportFrequency").value = "all";
            $("exportFrequency").options[1].disabled = !frame.visible;
            candidates = frame.series;
            renderSeries();
            notice(null);
            showOverlay();
        }
        function show(info) {
            if (spectrum) return;
            setup(null);
            const names = Array.isArray(info && info.variables) ? info.variables : [],
                first = Number(info && info.firstTimestampMs),
                last = Number(info && info.lastTimestampMs);
            if (!names.length || !Number.isFinite(first) || !Number.isFinite(last)) {
                candidates = [];
                $("exportSeries").textContent = "";
                notice("lw.noDataToExport");
                showOverlay();
                return;
            }
            candidates = names.map((name) => candidate(name, info, page));
            renderSeries();
            setupTimeline(first, last);
            notice(info.limitReached ? "lw.archiveTruncated" : info.limited ? "lw.memoryHistoryLimited" : null);
            showOverlay();
        }
        function renderSeries() {
            const box = $("exportSeries"),
                table = document.createElement("table"),
                header = table.createTHead().insertRow(),
                body = table.createTBody();
            ["lw.exportVariableName", "lw.exportDataType"].forEach(function (key) {
                const cell = document.createElement("th");
                cell.scope = "col";
                cell.dataset.i18n = key;
                cell.textContent = t(key);
                header.appendChild(cell);
            });
            box.replaceChildren(table);
            box.scrollTop = 0;
            candidates.forEach(function (item, index) {
                const row = body.insertRow(),
                    nameCell = row.insertCell(),
                    typeCell = row.insertCell(),
                    label = document.createElement("label"),
                    cb = document.createElement("input"),
                    name = document.createElement("span");
                cb.type = "checkbox";
                cb.checked = true;
                cb.dataset.index = String(index);
                name.className = "export-series-name";
                name.textContent = name.title = item.displayName;
                typeCell.className = "export-series-type";
                typeCell.textContent = typeCell.title = item.type || t("lw.unknownType");
                label.append(cb, name);
                nameCell.appendChild(label);
            });
        }
        function apply() {
            const picked = selected();
            if (!picked.length) {
                notice("lw.exportNoSeries");
                return;
            }
            const fileName =
                ($("exportFileName").value.trim() || $("exportFileName").placeholder).replace(/\.csv$/i, "") + ".csv";
            if (spectrum) {
                const band = $("exportFrequency").value === "visible" ? spectrum.visible : null;
                if (!picked.some((s) => fftCsv.binRange(s, band).count)) {
                    notice("lw.fftNoBins");
                    return;
                }
                const unit = $("exportUnit").value;
                page.post({
                    type: "exportCsv",
                    fileName,
                    historyRevision: page.historyRevision(),
                    spectrum: {
                        series: picked.map((s) => ({ ...s, hold: $("exportHold").checked ? s.hold : undefined })),
                        parameters: $("exportParameters").checked,
                        range: band,
                        unit,
                        floorDb: unit === spectrum.unit ? spectrum.floorDb : null
                    }
                });
                hide();
                return;
            }
            const opts = range();
            if (!opts) {
                notice("lw.exportInvalidRange");
                return;
            }
            page.post({
                type: "exportCsv",
                fileName,
                historyRevision: page.historyRevision(),
                names: picked.map(function (c) {
                    return c.name;
                }),
                fromMs: opts.from,
                toMs: opts.to
            });
            hide();
        }
        $("export").onclick = open;
        $("fftExport").onclick = openSpectrum;
        $("exportFocus").onclick = function () {
            if (!spectrum) return;
            $("exportSearch").value = "";
            filter();
            for (const cb of $("exportSeries").querySelectorAll("input")) {
                cb.checked = candidates[Number(cb.dataset.index)].name === spectrum.focus;
                if (cb.checked) cb.closest("tr").scrollIntoView?.({ block: "nearest" });
            }
        };
        $("exportCancel").onclick = hide;
        $("exportApply").onclick = apply;
        $("exportSearch").oninput = filter;
        $("exportSelectAll").onclick = function () {
            setSelection(false);
        };
        $("exportInvert").onclick = function () {
            setSelection(true);
        };
        overlay.onclick = function (e) {
            if (e.target === overlay) hide();
        };
        overlay.addEventListener("keydown", (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                hide();
            } else if (event.key === "Tab") {
                const controls = [...overlay.querySelectorAll("input:enabled, button:enabled, select:enabled")].filter(
                    (item) => !item.closest("[hidden]")
                );
                const index = event.shiftKey ? 0 : controls.length - 1;
                if (document.activeElement === controls[index]) {
                    event.preventDefault();
                    controls[event.shiftKey ? controls.length - 1 : 0].focus();
                }
            }
        });
        $("exportSeries").addEventListener("pointerdown", beginDrag);
        $("exportSeries").addEventListener("pointermove", moveDrag);
        $("exportSeries").addEventListener("pointerup", endDrag);
        $("exportSeries").addEventListener("pointercancel", endDrag);
        $("exportSeries").addEventListener("lostpointercapture", endDrag);
        $("exportSeries").onclick = function (event) {
            if (event.detail) event.preventDefault();
        };
        window.addEventListener("blur", function () {
            endDrag();
        });
        $("exportFromRange").oninput = function () {
            updateTimeline("from");
        };
        $("exportToRange").oninput = function () {
            updateTimeline("to");
        };
        return {
            open,
            selected,
            show,
            hide,
            apply,
            clear: hide,
            get candidates() {
                return candidates;
            },
            get drag() {
                return drag;
            }
        };
    }
    return { create };
});
