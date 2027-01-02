"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeChipView = factory();
})(globalThis, function () {
    const CHIP_STATUS_KEYS = {
        idle: "sb.notConnected",
        reading: "chip.stReading",
        ready: "chip.done",
        error: "chip.stError"
    };
    const CHIP_STATE_TEXT = {
        running: "Running",
        halted: "Halted",
        reset: "Reset",
        "debug-running": "Debug",
        sleeping: "Sleeping",
        unknown: "Unknown"
    };
    const CHIP_ICON =
        '<svg class="chip-ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1"/><path d="M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3"/></svg>';
    function statusLabel(state, t) {
        return t(CHIP_STATUS_KEYS[state] || "sb.notConnected");
    }
    function createEmpty(doc, t) {
        const empty = doc.createElement("div");
        empty.className = "empty";
        empty.setAttribute("data-i18n", "sb.chipEmpty");
        empty.textContent = t("sb.chipEmpty");
        return empty;
    }
    function chipEsc(t) {
        return String(t == null ? "" : t).replace(
            /[&<>"']/g,
            (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
        );
    }
    function chipStat(label, value) {
        return value
            ? '<div class="chip-stat"><span class="chip-k">' +
                  label +
                  '</span><span class="chip-v" title="' +
                  chipEsc(value) +
                  '">' +
                  chipEsc(value) +
                  "</span></div>"
            : "";
    }
    function chipProbe(info) {
        return [info.probeName || info.probe, info.transport].filter(Boolean).join(" · ");
    }
    function render(
        info,
        { t, icon = CHIP_ICON, states = CHIP_STATE_TEXT, moreOpen: chipMoreOpen, canControlTarget = true }
    ) {
        info = info || {};
        function chipRow(k, v, opt) {
            opt = opt || {};
            if (!v && !opt.always) return "";
            const cls = opt.muted ? " muted" : "";
            const copy = opt.copy
                ? '<button class="chip-copy" data-copy="' + chipEsc(opt.copy) + '">' + t("common.copy") + "</button>"
                : "";
            return (
                '<div class="chip-row"><span class="k">' +
                k +
                '</span><span class="v' +
                cls +
                '" title="' +
                chipEsc(v || "—") +
                '">' +
                chipEsc(v || "—") +
                "</span>" +
                copy +
                "</div>"
            );
        }
        const core = info.core || t("chip.unknownCore");
        const compat =
            info.authenticity === "compatible"
                ? t("chip.authCompat", { vendor: info.compatBrand || info.compatVendor || t("chip.vendorUnmarked") })
                : info.authenticity === "genuine"
                  ? t("chip.authGenuine")
                  : "";
        const fallbackSub =
            info.titleFallbackField && info[info.titleFallbackField] ? info[info.titleFallbackField] : info.targetName;
        const sub =
            (info.chip || info.series || fallbackSub || "—") +
            (info.authenticity === "compatible" ? " · " + t("chip.compatTag") : "");
        const stt = states[info.targetState] || info.targetState || "—";
        const icons = {
            pause: '<path d="M6 4v12m8-12v12" stroke-width="2.5" stroke-linecap="round"/>',
            continue: '<path d="M6 4.5 15 10 6 15.5z" fill="currentColor" stroke="none"/>',
            reset: '<path d="M16.5 10a6.5 6.5 0 1 1-1.6-4.3M16.5 3v4.5H12" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'
        };
        function controlButton(action, label) {
            const name = chipEsc(label);
            return (
                '<button type="button" class="chip-control" data-chip-action="' +
                action +
                '" aria-label="' +
                name +
                '" title="' +
                name +
                '"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" aria-hidden="true" focusable="false">' +
                icons[action] +
                "</svg></button>"
            );
        }
        const omitTargetState = info.omitTargetState === true;
        const allowControl =
            !omitTargetState && canControlTarget !== false && info.capabilities?.targetControl !== false;
        const toggle =
            info.targetState === "running"
                ? controlButton("pause", t("chip.pause"))
                : info.targetState === "halted"
                  ? controlButton("continue", t("chip.continue"))
                  : "";
        const controlsHtml = allowControl
            ? '<span class="chip-controls">' + toggle + controlButton("reset", t("chip.reset")) + "</span>"
            : "";
        const stateCard =
            '<div class="chip-stat chip-state-stat"><span class="chip-k">' +
            chipEsc(t("chip.targetState")) +
            '</span><span class="chip-v" title="' +
            chipEsc(stt) +
            '">' +
            chipEsc(stt) +
            "</span>" +
            controlsHtml +
            "</div>";
        const grid = [
            chipStat(t("chip.adapterClock"), info.clock),
            chipStat(t("chip.designer"), info.designer),
            omitTargetState ? "" : stateCard,
            chipStat(t("chip.debugProbe"), chipProbe(info))
        ].join("");
        const en = info.endian
            ? info.endian === "little"
                ? t("chip.endianLE")
                : info.endian === "big"
                  ? t("chip.endianBE")
                  : info.endian
            : "";
        const jep = info.designerCode
            ? (info.romDesigner ? info.romDesigner + " · " : "") + info.designerCode.replace(/^JEP106\s*/, "")
            : "";
        const g1 =
            [
                chipRow(t("chip.coreRev"), info.coreRevision),
                chipRow("CPUID", info.cpuid),
                chipRow(t("chip.coreMismatch"), info.coreMismatch),
                chipRow(t("chip.deviceId"), info.deviceId),
                chipRow(t("chip.revId"), info.revId),
                chipRow(t("chip.designer"), info.designer),
                chipRow("JEP106", jep),
                chipRow(t("chip.authenticity"), compat),
                chipRow(t("chip.romPart"), info.romPart),
                chipRow(t("chip.flashSize"), info.flashSize),
                chipRow(t("chip.endian"), en),
                chipRow(t("chip.uid"), info.uid, { copy: info.uid })
            ].join("") || chipRow(t("chip.info"), t("chip.openocdNoData"), { always: true, muted: true });
        const dbg = [info.probeName, info.probeVersion].filter(Boolean).join(" ") || info.probe;
        const g2 = [
            chipRow(t("chip.debugger"), dbg),
            chipRow(t("chip.transport"), info.transport),
            chipRow(t("chip.adapterClock"), info.clock),
            chipRow(t("chip.targetVoltage"), info.voltage || t("chip.voltageUnsupported"), {
                always: true,
                muted: !info.voltage
            }),
            chipRow(t(info.targetLabelKey || "chip.target"), info.targetName)
        ].join("");
        let g3 = "";
        if (!omitTargetState) {
            if (info.targetState === "halted") {
                g3 = [
                    chipRow(t("chip.targetState"), stt, { always: true }),
                    chipRow(t("chip.haltReason"), info.haltReason),
                    chipRow("PC", info.pc),
                    chipRow("SP", info.sp),
                    chipRow("LR", info.lr)
                ].join("");
            } else {
                g3 = [
                    chipRow(t("chip.targetState"), stt, { always: true }),
                    chipRow(t("chip.regInfo"), t("chip.regHint"), { always: true, muted: true })
                ].join("");
            }
        }
        g3 += chipRow(t("chip.readAt"), info.readAt ? new Date(info.readAt).toLocaleString() : "");
        g3 += chipRow(t("chip.stateError"), info.stateError);
        const groups =
            '<div class="chip-group"><div class="chip-group-title">' +
            t("chip.groupChip") +
            '</div><div class="chip-rows">' +
            g1 +
            '</div></div><div class="chip-group"><div class="chip-group-title">' +
            t("chip.groupDebug") +
            '</div><div class="chip-rows">' +
            g2 +
            "</div></div>" +
            (g3
                ? '<div class="chip-group"><div class="chip-group-title">' +
                  t("chip.groupRun") +
                  '</div><div class="chip-rows">' +
                  g3 +
                  "</div></div>"
                : "");
        return (
            '<div class="chip-hero">' +
            icon +
            '<div class="chip-hero-copy"><div class="chip-hero-core">' +
            chipEsc(core) +
            '</div><div class="chip-hero-sub" title="' +
            chipEsc(sub) +
            '">' +
            chipEsc(sub) +
            '</div></div></div><div class="chip-stats">' +
            grid +
            '</div><details class="chip-more"' +
            (chipMoreOpen ? " open" : "") +
            ' id="chipMore"><summary>' +
            t("chip.details") +
            "</summary>" +
            groups +
            "</details>"
        );
    }
    return { render, statusLabel, createEmpty };
});
