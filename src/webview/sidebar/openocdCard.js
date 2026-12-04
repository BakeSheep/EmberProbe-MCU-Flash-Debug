"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeOpenocdCard = factory();
})(globalThis, function () {
    // The OpenOCD environment banner in the sidebar's global notice area: checking and preparing show progress,
    // anything but ready stays as an actionable notice. The renderer owns the notice areas, so the card only
    // renders the state and caches the visible fields for a rebuilt view.
    function create({ api, uiState, setNotice, clearNotice, initialBackend = "openocd" }) {
        let backend = initialBackend === "probe-rs" ? "probe-rs" : "openocd";
        let last = backend === "probe-rs" ? null : uiState.sidebarStatus?.openocd || null;
        function clearStored() {
            if (uiState.sidebarStatus && "openocd" in uiState.sidebarStatus) {
                delete uiState.sidebarStatus.openocd;
                api?.setState?.(uiState);
            }
        }
        function render(message) {
            if (backend === "probe-rs") {
                last = null;
                clearStored();
                return clearNotice("global", "openocd");
            }
            const m = message || last;
            if (!m) return;
            if (m.state === "hidden") {
                last = null;
                clearStored();
                return clearNotice("global", "openocd");
            }
            last = m;
            uiState.sidebarStatus ||= {};
            const { state, key, params, message: text } = m;
            uiState.sidebarStatus.openocd = { state, key, params, message: text };
            api?.setState?.(uiState);
            const k = m.state || "checking",
                busy = k === "checking" || k === "preparing";
            if (k === "ready") return clearNotice("global", "openocd");
            const action = (labelKey, name, primary) => ({
                label: { key: labelKey },
                primary,
                message: { type: "openocdAction", action: name }
            });
            setNotice("global", "openocd", {
                level: busy ? "info" : k === "missing" ? "warning" : "error",
                busy,
                title: { key: "sb.openocdEnv" },
                text: m.key ? { key: m.key, params: m.params } : m.message || { key: "oc.checking" },
                actions: busy ? [] : [action("sb.selectPath", "select", true), action("sb.recheck", "check")],
                dismissible: false
            });
        }
        return {
            render() {
                render(last);
            },
            onStatus(message) {
                render(message || {});
            },
            onBackend(message) {
                if (!message) return;
                backend = message.backend === "probe-rs" ? "probe-rs" : "openocd";
                if (backend === "probe-rs") {
                    last = null;
                    clearStored();
                    clearNotice("global", "openocd");
                } else if (last) {
                    render(last);
                }
            }
        };
    }
    return { create };
});
