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
    const BUILTIN_FIELD_COMMANDS = new Set([
        "mcu-vscode.selectBackend",
        "mcu-vscode.selectElf",
        "mcu-vscode.selectDebugger",
        "mcu-vscode.selectMcuCore",
        "mcu-vscode.selectProbeRsChip"
    ]);
    function create({ document, t, setNotice, clearNotice, initialConfigFields = null, onCommand = null }) {
        const mcuConfigSection = document.getElementById("mcuConfigSection");
        const backendRow = '[data-command="mcu-vscode.selectBackend"]';
        const state = {
            busy: false,
            notices: new Map(),
            configFields: Array.isArray(initialConfigFields) ? initialConfigFields : null
        };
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
        function syncDynamicFields(fields) {
            const tree = mcuConfigSection?.querySelector(":scope > .tree");
            if (!tree) return;
            for (const existing of tree.querySelectorAll(".dynamic-config-field")) existing.remove();
            if (!Array.isArray(fields)) return;
            for (const field of fields) {
                if (!field?.selectCommand || BUILTIN_FIELD_COMMANDS.has(field.selectCommand)) continue;
                const button = document.createElement("button");
                button.className = "tree-row dynamic-config-field";
                button.dataset.command = field.selectCommand;
                if (typeof onCommand === "function") {
                    button.onclick = (event) => onCommand(field.selectCommand, event);
                }
                const copy = document.createElement("span");
                copy.className = "row-copy";
                const label = document.createElement("span");
                if (field.labelKey) {
                    label.dataset.i18n = field.labelKey;
                    label.textContent = t(field.labelKey);
                } else {
                    label.textContent = field.label || field.id || "";
                }
                const small = document.createElement("small");
                const value = field.value ? String(field.value) : "";
                if (value) {
                    small.textContent = value;
                    small.title = value;
                } else {
                    small.dataset.i18n = "common.notSelected";
                    small.textContent = t("common.notSelected");
                }
                copy.append(label, small);
                button.append(copy);
                if (field.required === false) {
                    const tag = document.createElement("span");
                    tag.className = "tag";
                    tag.dataset.i18n = "common.optional";
                    tag.textContent = t("common.optional");
                    button.append(tag);
                }
                tree.append(button);
            }
        }
        function renderBackend(message, busy = state.busy) {
            if (!message) return;
            const hasFields = Array.isArray(message.configFields);
            if (hasFields) state.configFields = message.configFields;
            const fieldCommands = hasFields
                ? new Set(message.configFields.map((field) => field.selectCommand).filter(Boolean))
                : null;
            const backendValue = mcuConfigSection?.querySelector(`${backendRow} small`);
            if (backendValue && (message.displayName || message.backend))
                backendValue.textContent = message.displayName || message.backend;
            if (hasFields) {
                const openocdTargetRow = mcuConfigSection?.querySelector('[data-command="mcu-vscode.selectMcuCore"]');
                if (openocdTargetRow) openocdTargetRow.hidden = !fieldCommands.has("mcu-vscode.selectMcuCore");
                const probeRsChipRow = mcuConfigSection?.querySelector('[data-command="mcu-vscode.selectProbeRsChip"]');
                if (probeRsChipRow) probeRsChipRow.hidden = !fieldCommands.has("mcu-vscode.selectProbeRsChip");
                const debuggerField = message.configFields.find((field) => field?.id === "debugger");
                const debuggerRow = mcuConfigSection?.querySelector(".debugger-config-row");
                if (debuggerRow)
                    debuggerRow.hidden = message.hideDebuggerRow === true || debuggerField?.hidden === true;
                syncDynamicFields(state.configFields);
                for (const field of message.configFields) {
                    if (field?.selectCommand && field.value !== undefined && field.id !== "debugger")
                        showConfigValue(`[data-command="${field.selectCommand}"]`, field.value);
                }
            } else if (typeof message.hideDebuggerRow === "boolean") {
                const debuggerRow = mcuConfigSection?.querySelector(".debugger-config-row");
                if (debuggerRow) debuggerRow.hidden = message.hideDebuggerRow;
            }
            const autoDetect = mcuConfigSection?.querySelector(".auto-row small");
            if (autoDetect && message.autoDetectDescriptionKey) {
                autoDetect.dataset.i18n = message.autoDetectDescriptionKey;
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
                const area = capability?.area || (CONFIG_REASONS.has(reason) ? "config" : featureArea);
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
                if (
                    prev &&
                    JSON.stringify(prev.action) === JSON.stringify(action) &&
                    prev.level === level &&
                    state.busy === busy
                )
                    continue;
                const button =
                    typeof action === "string"
                        ? NOTICE_ACTIONS[action]
                        : action && typeof action === "object" && typeof action.command === "string" && action.command
                          ? {
                                label: action.labelKey ? { key: action.labelKey } : action.label || action.command,
                                command: action.command
                            }
                          : null;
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
        function activeTargetCommand() {
            if (Array.isArray(state.configFields)) {
                const target = state.configFields.find((field) => field?.id !== "debugger" && field?.selectCommand);
                if (target) return target.selectCommand;
            }
            const probeRsChipRow = mcuConfigSection?.querySelector('[data-command="mcu-vscode.selectProbeRsChip"]');
            return probeRsChipRow && !probeRsChipRow.hidden
                ? "mcu-vscode.selectProbeRsChip"
                : "mcu-vscode.selectMcuCore";
        }
        function configurationIncomplete() {
            if (!mcuConfigSection) return false;
            const commands = new Set(["mcu-vscode.selectElf"]);
            if (Array.isArray(state.configFields)) {
                for (const field of state.configFields) {
                    if (field?.required !== false && field?.selectCommand) commands.add(field.selectCommand);
                }
            } else {
                commands.add("mcu-vscode.selectDebugger");
                commands.add(activeTargetCommand());
            }
            return [...commands].some((command) => {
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
                const targetCommand = activeTargetCommand();
                const chip = targetCommand ? configName(`[data-command="${targetCommand}"]`) : "";
                const debuggerRow = mcuConfigSection?.querySelector(".debugger-config-row");
                const probe = debuggerRow && !debuggerRow.hidden ? configName(".debugger-config-row") : "";
                const family = chip && chip === chip.toLowerCase() ? chip.toUpperCase().replace(/X$/, "x") : chip;
                const probeLabel = probe ? PROBE_NAMES.find(([pattern]) => pattern.test(probe))?.[1] || probe : "";
                shown = [family, probeLabel].filter(Boolean).join(" · ");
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
