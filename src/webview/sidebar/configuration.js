"use strict";
window.EmberProbeSidebarConfiguration = (() => {
    const FEATURE_CONTROLS = [
        ["flash", ".primary-actions", '[data-command="mcu-vscode.download"]'],
        ["debug", ".primary-actions", '[data-command="mcu-vscode.debug"], [data-command="mcu-vscode.attachDebug"]'],
        ["autoDetect", ".auto-row", '[data-command="mcu-vscode.autoDetect"]'],
        ["chip", "#noticeChip", "#chipRead"],
        ["sampling", "#liveCard", "#liveToggle"],
        ["rtt", "#noticeRtt", "#rttToggle"],
        ["peripherals", "#peripheralStatus", "#peripheralRefresh"],
        ["rtos", "#rtosSection .peripheral-controls", "#rtosRefresh"],
        ["dataBreakpoints", "#liveValues", ""]
    ];
    function create({ document, t, api }) {
        const mcuConfigSection = document.getElementById("mcuConfigSection");
        const backendRow = '[data-command="mcu-vscode.selectBackend"]';
        const state = { backend: null, busy: false };
        function renderHint(id, anchor, key, action, selector = "") {
            let hint = document.getElementById(id);
            if (!hint && key && anchor) {
                hint = document.createElement("div");
                hint.id = id;
                hint.className = "backend-hint";
                hint.setAttribute("role", "status");
                anchor.after(hint);
            }
            if (!hint) return;
            hint.hidden = !key;
            hint.textContent = key ? t(key) : "";
            if (key && (action === "switchToOpenOcd" || action === "selectChip")) {
                const button = document.createElement("button");
                button.type = "button";
                button.className = "mini";
                const selectChip = action === "selectChip";
                button.textContent = t(selectChip ? "native.chooseChip" : "backend.switchToOpenOcd");
                button.disabled = state.busy;
                button.addEventListener("click", () =>
                    api?.postMessage({
                        type: "executeCommand",
                        cmd: selectChip ? "mcu-vscode.selectProbeRsChip" : "mcu-vscode.switchToOpenOcd"
                    })
                );
                hint.append(button);
            }
            if (!selector) return;
            for (const control of document.querySelectorAll(selector)) {
                if (key) {
                    control.setAttribute("aria-disabled", "true");
                    control.setAttribute("aria-describedby", id);
                } else if (control.getAttribute("aria-describedby") === id) {
                    control.removeAttribute("aria-disabled");
                    control.removeAttribute("aria-describedby");
                }
            }
        }
        function renderBackend(message = state.backend, busy = state.busy) {
            if (!message) return;
            state.backend = message;
            state.busy = busy;
            const backendValue = mcuConfigSection?.querySelector(`${backendRow} small`);
            if (backendValue) backendValue.textContent = message.backend === "probe-rs" ? "probe-rs" : "OpenOCD";
            if (message.chip !== undefined)
                showConfigValue('[data-command="mcu-vscode.selectProbeRsChip"]', message.chip);
            for (const [feature, anchor, selector] of FEATURE_CONTROLS) {
                const capability = message.capabilities?.[feature];
                // RTT must be stoppable while waiting for a backend change.
                const selectorToDisable =
                    (feature === "rtt" || feature === "sampling") && message.pending ? "" : selector;
                renderHint(
                    `backendHint-${feature}`,
                    document.querySelector(anchor),
                    capability?.reason,
                    capability?.action,
                    selectorToDisable
                );
            }
            renderHint(
                "backendHint-config",
                mcuConfigSection?.querySelector(backendRow),
                message.pending ? "backend.switchPending" : message.legacy ? "backend.legacy" : "",
                null
            );
            renderConfigSummary();
        }
        document.addEventListener(
            "click",
            (event) => {
                if (!event.target.closest?.('[aria-disabled="true"][aria-describedby^="backendHint-"]')) return;
                event.preventDefault();
                event.stopImmediatePropagation();
            },
            true
        );
        function configurationIncomplete() {
            if (!mcuConfigSection) return false;
            const commands = [
                "mcu-vscode.selectElf",
                "mcu-vscode.selectDebugger",
                configName(backendRow) === "probe-rs" ? "mcu-vscode.selectProbeRsChip" : "mcu-vscode.selectMcuCore"
            ];
            return commands.some((command) => {
                const row = mcuConfigSection.querySelector(`[data-command="${command}"]`);
                const value = row?.querySelector("small");
                return !value || value.dataset.i18n === "common.notSelected" || !value.textContent.trim();
            });
        }
        // The folded configuration card names the chip family and probe once ELF, debugger and target are all chosen.
        function configName(row) {
            const value = mcuConfigSection?.querySelector(`${row} .row-copy > small`);
            if (!value || value.dataset.i18n === "common.notSelected") return "";
            return value.textContent
                .trim()
                .split(/[\\/]/)
                .pop()
                .replace(/\.cfg$/i, "");
        }
        const PROBE_NAMES = [
            [/^jlink/i, "J-Link"],
            [/^stlink/i, "ST-Link"],
            [/^cmsis-dap/i, "CMSIS-DAP"]
        ];
        function renderConfigSummary() {
            const summary = document.getElementById("mcuConfigSummary");
            if (!summary) return;
            let shown = "";
            if (!configurationIncomplete()) {
                // OpenOCD names targets in lower case ("stm32f4x"); the family reads as STM32F4x.
                const native = configName(backendRow) === "probe-rs";
                const chip = configName(
                    `[data-command="${native ? "mcu-vscode.selectProbeRsChip" : "mcu-vscode.selectMcuCore"}"]`
                );
                const probe = configName(".debugger-config-row");
                const family = chip === chip.toLowerCase() ? chip.toUpperCase().replace(/X$/, "x") : chip;
                shown = `${family} · ${PROBE_NAMES.find(([pattern]) => pattern.test(probe))?.[1] || probe}`;
            }
            summary.textContent = shown;
            summary.title = shown;
        }
        function showConfigValue(row, name) {
            const value = document.querySelector(`${row} .row-copy > small`);
            if (!value) return;
            value.textContent = name || t("common.notSelected");
            value.title = name;
            if (name) value.removeAttribute("data-i18n");
            else value.setAttribute("data-i18n", "common.notSelected");
        }
        function showDebuggerConfig(name) {
            showConfigValue(".debugger-config-row", name);
            renderConfigSummary();
        }
        function revealIncomplete(e, uiState, api) {
            if (e?.currentTarget?.hasAttribute?.("data-config-free")) return;
            if (!configurationIncomplete() || !mcuConfigSection || mcuConfigSection.open) return;
            mcuConfigSection.open = true;
            uiState.sections ||= {};
            uiState.sections.mcuConfigSection = true;
            api?.setState?.(uiState);
        }
        // An operation that cannot choose a probe opens the list where the user picks one.
        return {
            incomplete: configurationIncomplete,
            revealIncomplete,
            renderBackend,
            renderSummary: renderConfigSummary,
            showDebugger: showDebuggerConfig
        };
    }
    return { create };
})();
