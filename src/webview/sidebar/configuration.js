"use strict";
window.EmberProbeSidebarConfiguration = (() => {
    const FEATURE_CONTROLS = [
        ["flash", "flash", '[data-command="mcu-vscode.download"]'],
        ["debug", "flash", '[data-command="mcu-vscode.debug"], [data-command="mcu-vscode.attachDebug"]'],
        ["autoDetect", "config", '[data-command="mcu-vscode.autoDetect"]'],
        ["chip", "chip", "#chipRead"],
        ["sampling", "live", "#liveToggle"],
        ["rtt", "rtt", "#rttToggle"],
        ["peripherals", "peripherals", "#peripheralRefresh"],
        ["rtos", "rtos", "#rtosRefresh"]
    ];
    const CONFIG_REASONS = new Set([
        "native.chipRequired",
        "backend.helperAbsolutePath",
        "backend.helperUnavailable",
        "backend.helperPackageInvalid",
        "backend.switchPending"
    ]);
    const NOTICE_ACTIONS = {
        selectChip: { label: { key: "native.pickChip" }, command: "mcu-vscode.selectProbeRsChip" },
        switchToOpenOcd: { label: { key: "backend.switchToOpenOcd" }, command: "mcu-vscode.switchToOpenOcd" },
        configureTransport: { label: { key: "backend.configureTransport" }, command: "mcu-vscode.configureTransport" },
        configureHelper: { label: { key: "sb.selectPath" }, command: "mcu-vscode.configureHelper" },
        installHelper: { label: { key: "sb.selectPath" }, command: "mcu-vscode.configureHelper" },
        stopProbeSession: { label: { key: "sb.stop" }, command: "mcu-vscode.stopProbeSession" }
    };
    const BLOCKED_CONTROL = '[aria-disabled="true"][aria-describedby^="backend-notice-"]';
    function create({ document, t, setNotice, clearNotice }) {
        const mcuConfigSection = document.getElementById("mcuConfigSection");
        const backendRow = '[data-command="mcu-vscode.selectBackend"]';
        const state = { busy: false, notices: new Map() };
        function describeControls(selector, id) {
            if (!selector) return;
            for (const control of document.querySelectorAll(selector)) {
                if (id) {
                    control.setAttribute("aria-disabled", "true");
                    control.setAttribute("aria-describedby", id);
                } else if (control.matches(BLOCKED_CONTROL)) {
                    control.removeAttribute("aria-disabled");
                    control.removeAttribute("aria-describedby");
                }
            }
        }
        function renderBackend(message, busy = state.busy) {
            if (!message) return;
            const backendValue = mcuConfigSection?.querySelector(`${backendRow} small`);
            const native = message.backend === "probe-rs";
            if (backendValue) backendValue.textContent = message.displayName || (native ? "probe-rs" : "OpenOCD");
            const openocdTargetRow = mcuConfigSection?.querySelector('[data-command="mcu-vscode.selectMcuCore"]');
            if (openocdTargetRow) openocdTargetRow.hidden = native;
            const probeRsChipRow = mcuConfigSection?.querySelector('[data-command="mcu-vscode.selectProbeRsChip"]');
            if (probeRsChipRow) probeRsChipRow.hidden = !native;
            const autoDetect = mcuConfigSection?.querySelector(".auto-row small");
            if (autoDetect) {
                autoDetect.dataset.i18n = native ? "sb.autoDetectProbeRsDesc" : "sb.autoDetectDesc";
                autoDetect.textContent = t(autoDetect.dataset.i18n);
            }
            if (message.chip !== undefined)
                showConfigValue('[data-command="mcu-vscode.selectProbeRsChip"]', message.chip);
            const next = new Map();
            const addNotice = (area, reason, action, level = "info") => {
                const id = `backend-notice-${area}-${reason}`;
                const existing = next.get(id);
                const resolvedLevel = existing?.level === "warning" || level === "warning" ? "warning" : "info";
                next.set(id, { area, reason, action: action || existing?.action || null, level: resolvedLevel });
                return id;
            };
            for (const [feature, featureArea, selector] of FEATURE_CONTROLS) {
                const capability = message.capabilities?.[feature];
                const reason = capability?.reason;
                const skipDuplicatePending = message.pending && reason === "backend.switchPending";
                const area = CONFIG_REASONS.has(reason) ? "config" : featureArea;
                const level = capability?.state === "blocked" && reason !== "native.chipRequired" ? "warning" : "info";
                const id = reason
                    ? skipDuplicatePending
                        ? "backend-notice-global-switch"
                        : addNotice(area, reason, capability.action, level)
                    : "";
                const canStop = message.pending && (feature === "rtt" || feature === "sampling");
                describeControls(selector, canStop ? "" : id);
            }
            if (!message.pending && message.legacy) addNotice("config", "backend.legacy", null, "warning");
            for (const [id, { area }] of state.notices) if (!next.has(id)) clearNotice(area, id);
            for (const [id, { area, reason, action, level }] of next) {
                const prev = state.notices.get(id);
                if (prev && prev.action === action && prev.level === level && state.busy === busy) continue;
                const button = NOTICE_ACTIONS[action];
                setNotice(area, id, {
                    level,
                    text: { key: reason },
                    actions: button ? [{ ...button, disabled: busy }] : [],
                    dismissible: false,
                    decorate: (card) => (card.id = id)
                });
            }
            state.notices = next;
            state.busy = busy;
            renderConfigSummary();
        }
        document.addEventListener(
            "click",
            (event) => {
                const control = event.target.closest?.(BLOCKED_CONTROL);
                if (!control) return;
                if (mcuConfigSection && control.getAttribute("aria-describedby").startsWith("backend-notice-config-"))
                    mcuConfigSection.open = true;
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
