"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeOpenocdCard = factory();
})(globalThis, function () {
    // The backend environment banner in the sidebar's global notice area: checking and preparing show progress,
    // anything but ready stays as an actionable notice. Supports both legacy `openocdStatus` messages and generic
    // `backendHealthStatus` / `backendStatus` messages so additional backends require zero frontend changes.
    function create({ api, uiState, setNotice, clearNotice, initialUsesLegacyHealth = true }) {
        let last = uiState.sidebarStatus?.openocd || null;
        let lastHealth = uiState.sidebarStatus?.backendHealth || null;
        let backendStatus = uiState.sidebarStatus?.backend || null;
        function usesLegacyHealth(status = backendStatus) {
            if (typeof status?.usesLegacyHealthChannel === "boolean") return status.usesLegacyHealthChannel;
            return initialUsesLegacyHealth !== false;
        }
        function clearStored() {
            if (uiState.sidebarStatus && "openocd" in uiState.sidebarStatus) {
                delete uiState.sidebarStatus.openocd;
                api?.setState?.(uiState);
            }
        }
        function render(message) {
            if (!usesLegacyHealth()) {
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
        function clearStoredHealth() {
            lastHealth = null;
            if (uiState.sidebarStatus && "backendHealth" in uiState.sidebarStatus) {
                delete uiState.sidebarStatus.backendHealth;
                api?.setState?.(uiState);
            }
            clearNotice("global", "backend-health");
        }
        function renderHealth(message) {
            const m = message || lastHealth;
            if (!m) return;
            if (m.backendId && backendStatus?.backend && m.backendId !== backendStatus.backend) return;
            const k = m.state || "checking",
                busy = k === "checking" || k === "preparing";
            if (k === "ready" || k === "hidden") return clearStoredHealth();
            lastHealth = m;
            uiState.sidebarStatus ||= {};
            uiState.sidebarStatus.backendHealth = m;
            api?.setState?.(uiState);
            const actions = busy
                ? []
                : (Array.isArray(m.actions) ? m.actions : []).map((entry) => ({
                      label: entry.labelKey ? { key: entry.labelKey } : entry.label || entry.id,
                      primary: !!entry.primary,
                      message: { type: "backendHealthAction", backendId: m.backendId, action: entry.id }
                  }));
            setNotice("global", "backend-health", {
                level: busy ? "info" : k === "missing" ? "warning" : "error",
                busy,
                title: m.titleKey ? { key: m.titleKey } : m.title || m.backendId || { key: "sb.openocdEnv" },
                text: m.key ? { key: m.key, params: m.params } : m.message || { key: "oc.checking" },
                actions,
                dismissible: false
            });
        }
        function renderBackendStatus(message) {
            if (!message || typeof message !== "object") return;
            const previousBackend = backendStatus?.backend;
            backendStatus = message;
            uiState.sidebarStatus ||= {};
            uiState.sidebarStatus.backend = message;
            api?.setState?.(uiState);
            if (message.pending) {
                setNotice("global", "backend-switch", {
                    level: "warning",
                    busy: false,
                    text: { key: "backend.switchPending" },
                    actions: [],
                    dismissible: false
                });
            } else {
                clearNotice("global", "backend-switch");
            }
            if (
                usesLegacyHealth(message) ||
                (previousBackend && previousBackend !== message.backend) ||
                (lastHealth?.backendId && lastHealth.backendId !== message.backend)
            )
                clearStoredHealth();
            if (!usesLegacyHealth(message)) render();
        }
        return {
            render() {
                render(last);
                if (lastHealth && !usesLegacyHealth()) renderHealth(lastHealth);
                if (backendStatus) renderBackendStatus(backendStatus);
            },
            onStatus(message) {
                render(message || {});
            },
            onBackendHealth(message) {
                renderHealth(message || {});
            },
            onBackendStatus(message) {
                renderBackendStatus(message);
            },
            canControlTarget() {
                const state = backendStatus?.capabilities?.targetControl?.state;
                return state === undefined || state === "available";
            },
            routes: {
                openocdStatus: (message) => render(message || {}),
                backendStatus: (message) => renderBackendStatus(message),
                backendHealthStatus: (message) => renderHealth(message || {})
            }
        };
    }
    return { create };
});
