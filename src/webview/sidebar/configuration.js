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
        switchToOpenOcd: { label: { key: "backend.switchToOpenOcd" }, command: "mcu-vscode.switchToOpenOcd" }
    };
    const BLOCKED_CONTROL = '[aria-disabled="true"][aria-describedby^="backend-notice-"]';
    const SLIDERS_ICON =
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>';
    const PROBE_FAMILY_LABELS = {
        jlink: "J-Link",
        "cmsis-dap": "CMSIS-DAP",
        stlink: "ST-Link",
        xds110: "XDS110",
        nulink: "Nu-Link",
        "near-dap": "Near-DAP"
    };
    const PROBE_CARD_ICONS = {
        usb: '<path d="M12 3v13"/><circle cx="12" cy="19" r="2.5"/><path d="m9 6 3-3 3 3M12 13l-5-3V8M12 11l5-3V6"/><rect x="5.5" y="6" width="3" height="2"/><circle cx="17" cy="5" r="1.2"/>',
        wireless:
            '<circle cx="12" cy="12" r="2"/><path d="M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.5 5.5a9.2 9.2 0 0 0 0 13M18.5 5.5a9.2 9.2 0 0 1 0 13"/>',
        wifi: '<path d="M4.5 9.5a11 11 0 0 1 15 0M7.8 13a6.5 6.5 0 0 1 8.4 0"/><circle cx="12" cy="17.5" r="1.5"/>',
        info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
        current: '<path d="m5 12.5 4.5 4.5L19 7.5"/>'
    };

    function resolveNearDap(message) {
        if (!message || typeof message !== "object") {
            return { active: false, mode: "", port: "", wifiHost: "", label: "" };
        }
        const wifiHost = typeof message.nearDapWifiHost === "string" ? message.nearDapWifiHost.trim() : "";
        const port = typeof message.nearDapPort === "string" ? message.nearDapPort.trim() : "";
        const label = typeof message.nearDapLabel === "string" ? message.nearDapLabel.trim() : "";
        const rawMode = typeof message.nearDapMode === "string" ? message.nearDapMode.trim().toLowerCase() : "";
        const mode =
            rawMode === "wired" || rawMode === "wifi" || rawMode === "sle"
                ? rawMode
                : wifiHost || /^wi-?fi\b/i.test(label)
                  ? "wifi"
                  : port || label
                    ? "sle"
                    : "";
        const active = Boolean(mode && (wifiHost || port || label));
        return { active, mode, port, wifiHost, label };
    }

    function create({ document, t, setNotice, clearNotice, initialNearDap = null }) {
        const mcuConfigSection = document.getElementById("mcuConfigSection");
        const backendRow = '[data-command="mcu-vscode.selectBackend"]';
        const state = {
            busy: false,
            nearDap: resolveNearDap(initialNearDap),
            lastBackend: null,
            notices: new Map()
        };

        function formatNearDapBackend(nearDap) {
            if (!nearDap.active) return "";
            const modeText = t(`neardap.mode.${nearDap.mode}`);
            const target =
                nearDap.mode === "wifi"
                    ? nearDap.wifiHost || nearDap.label.replace(/^wi-?fi\s+/i, "")
                    : nearDap.port.toLowerCase() === "auto"
                      ? t("neardap.portAutoShort")
                      : nearDap.port || nearDap.label;
            return ["Near-DAP", modeText, target].filter(Boolean).join(" · ");
        }

        function classifyNearDapRssi(rssi) {
            if (typeof rssi !== "number" || !Number.isFinite(rssi) || rssi >= 0) return "unavailable";
            if (rssi >= -55) return "excellent";
            if (rssi >= -70) return "good";
            if (rssi >= -82) return "fair";
            return "weak";
        }

        function describeNearDapCard(device, view, source) {
            const isWifi = Boolean(device.wifiEndpoint || device.connectionMode === "wifi");
            const activeMode = isWifi
                ? "wifi"
                : device.connectionMode || (device.selected ? view?.nearDapMode || "sle" : "sle");
            const wifiAddress = device.wifiAddress || String(device.wifiEndpoint || "").replace(/:4441$/, "");
            const isPaired = Boolean(
                device.peerPinned || device.pinnedMac || String(device.linkState || "").toUpperCase() === "READY"
            );
            const pairText = activeMode === "sle" ? t(isPaired ? "neardap.paired" : "neardap.unpaired") : "";
            const rawRssi = activeMode === "sle" ? device.sleRssi : activeMode === "wifi" ? device.wifiRssi : null;
            const rssiLevel = classifyNearDapRssi(rawRssi);
            const rssiText = t(`neardap.rssi.${rssiLevel}`);
            const detail = [t(`neardap.modeShort.${activeMode}`), pairText, rssiText].filter(Boolean).join(" · ");
            const firmwareLabel = device.fwVersion
                ? device.gitSha
                    ? `v${device.fwVersion} (${device.gitSha})`
                    : `v${device.fwVersion}`
                : "";
            const rssiTooltip =
                activeMode === "wired"
                    ? ""
                    : typeof rawRssi === "number" && Number.isFinite(rawRssi) && rawRssi < 0
                      ? t("neardap.cardTooltipRssiDbm", { level: rssiText, rssi: rawRssi })
                      : t("neardap.cardTooltipRssiUnavailable");
            const tooltip = [
                activeMode ? t("neardap.cardTooltipMode", { mode: t(`neardap.mode.${activeMode}`) }) : "Near-DAP",
                isWifi
                    ? t("neardap.cardTooltipWifi", { endpoint: device.wifiEndpoint || wifiAddress })
                    : device.port
                      ? t("neardap.cardTooltipPort", { port: device.port })
                      : "",
                rssiTooltip,
                firmwareLabel ? t("neardap.cardTooltipFirmware", { version: firmwareLabel }) : "",
                device.swdOwner && device.swdOwner !== "NONE"
                    ? t("neardap.cardTooltipSwdOwner", { owner: device.swdOwner })
                    : "",
                device.localMac ? t("neardap.cardTooltipMac", { mac: device.localMac }) : "",
                !isWifi && device.pinnedMac ? t("neardap.cardTooltipPinned", { mac: device.pinnedMac }) : "",
                !isWifi && device.peerMac && device.peerMac !== "000000000000"
                    ? t("neardap.cardTooltipPeer", { mac: device.peerMac })
                    : "",
                device.targetLabel ? t("probe.targetFound", { chip: device.targetLabel }) : "",
                device.selected ? [t("probe.inUse"), source].filter(Boolean).join(" · ") : t("neardap.cardTooltipHint"),
                device.reasonKey ? t(device.reasonKey) : ""
            ]
                .filter(Boolean)
                .join("\n");
            const icon = isWifi ? "wifi" : activeMode === "sle" ? "wireless" : "usb";
            return { icon, detail, tooltip };
        }

        function describeAbsentNearDap(view) {
            const mode = view?.nearDapMode === "wired" || view?.nearDapMode === "wifi" ? view.nearDapMode : "sle";
            const target = view?.probeSerial || t("probe.noSerialShort");
            return [t(`neardap.mode.${mode}`), target].filter(Boolean).join(" · ");
        }

        function createNearDapConfigButton(device, { disabled = false, inUse = false } = {}) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "probe-more-button probe-near-dap-config";
            button.dataset.deviceId = device?.id || "";
            button.dataset.port = device?.port || "";
            button.dataset.transportKind = device?.wifiEndpoint || device?.transportKind === "tcp" ? "tcp" : "serial";
            const target = device?.wifiAddress || device?.wifiEndpoint || device?.port || "Near-DAP";
            button.setAttribute("aria-label", t("neardap.quickConfigAria", { target }));
            button.title = inUse ? t("neardap.configInUse") : t("neardap.quickConfigTitle");
            button.disabled = Boolean(disabled || inUse);
            button.insertAdjacentHTML("afterbegin", SLIDERS_ICON);
            const label = document.createElement("span");
            label.textContent = t("neardap.quickConfig");
            button.append(label);
            return button;
        }

        function probeCard({
            deviceId,
            icon,
            title,
            detail,
            tooltip,
            tag,
            tagClass,
            selected,
            current,
            selectable,
            info,
            warn
        }) {
            const card = document.createElement("div");
            card.className =
                "tree-row probe-card" +
                (info ? " probe-info-card" : "") +
                (warn ? " warn" : "") +
                (selected ? " selected" : "");
            const main = document.createElement(info ? "span" : "button");
            main.className = "probe-card-main";
            if (!info) {
                main.type = "button";
                main.dataset.deviceId = deviceId || "";
                main.dataset.selectable = selectable ? "1" : "";
                main.setAttribute("aria-pressed", selected ? "true" : "false");
            }
            const iconSvg = PROBE_CARD_ICONS[icon || (info ? "info" : "usb")] || PROBE_CARD_ICONS.usb;
            main.insertAdjacentHTML("afterbegin", '<svg viewBox="0 0 24 24" aria-hidden="true">' + iconSvg + "</svg>");
            const copy = document.createElement("span");
            copy.className = "row-copy";
            const name = document.createElement("span");
            name.textContent = title;
            copy.append(name);
            if (detail) {
                const small = document.createElement("small");
                small.textContent = detail;
                copy.append(small);
            }
            main.append(copy);
            card.append(main);
            if (current)
                card.insertAdjacentHTML(
                    "beforeend",
                    '<svg class="probe-current" viewBox="0 0 24 24" aria-hidden="true">' +
                        PROBE_CARD_ICONS.current +
                        "</svg>"
                );
            if (tag) {
                const label = document.createElement("span");
                label.className = "tag " + (tagClass || "");
                label.textContent = tag;
                card.append(label);
            }
            card.title = tooltip || "";
            return card;
        }

        function createAbsentProbeCard(view, error, busyState) {
            const absentNearDap = view.family === "near-dap";
            const card = probeCard({
                icon: absentNearDap && view.nearDapMode === "wifi" ? "wifi" : "usb",
                title: PROBE_FAMILY_LABELS[view.family] || view.family || "USB",
                detail: absentNearDap ? describeAbsentNearDap(view) : view.probeSerial || t("probe.noSerialShort"),
                tooltip: error,
                tag: t("probe.absentTag"),
                tagClass: "warn",
                selected: true
            });
            if (absentNearDap) {
                card.append(
                    createNearDapConfigButton(
                        {
                            port: view.nearDapMode === "wifi" ? "" : view.probeSerial || "",
                            transportKind: view.nearDapMode === "wifi" ? "tcp" : "serial"
                        },
                        busyState
                    )
                );
            }
            return card;
        }

        function createDeviceProbeCard(device, view, source, busyState) {
            const isNearDap = device.family === "near-dap";
            const switchesScript =
                !isNearDap && view.state !== "unconfigured" && !device.matchesDebugger && device.defaultConfig;
            const nearDap = isNearDap ? describeNearDapCard(device, view, source) : null;
            const card = probeCard({
                deviceId: device.id,
                icon: nearDap?.icon,
                title: PROBE_FAMILY_LABELS[device.family] || device.family || "USB",
                detail: isNearDap
                    ? nearDap.detail
                    : [
                          device.trustedSerial || device.serial || t("probe.noSerialShort"),
                          device.targetCore || "",
                          !device.selectable && device.reasonKey ? t(device.reasonKey) : ""
                      ]
                          .filter(Boolean)
                          .join(" · "),
                tooltip: isNearDap
                    ? nearDap.tooltip
                    : [
                          device.name,
                          device.id,
                          device.targetLabel ? t("probe.targetFound", { chip: device.targetLabel }) : "",
                          device.selected ? [t("probe.inUse"), source].filter(Boolean).join(" · ") : "",
                          device.reasonKey ? t(device.reasonKey) : "",
                          switchesScript ? t("probe.otherFamily", { name: device.defaultConfig }) : ""
                      ]
                          .filter(Boolean)
                          .join("\n"),
                selected: device.selected,
                current: device.selected,
                selectable: device.selectable
            });
            if (isNearDap) card.append(createNearDapConfigButton(device, busyState));
            return card;
        }

        function syncNearDapButtons(container, busy, inUse) {
            container?.querySelectorAll("button.probe-near-dap-config").forEach((button) => {
                button.disabled = Boolean(busy || inUse);
                button.title = inUse && !busy ? t("neardap.configInUse") : t("neardap.quickConfigTitle");
            });
        }

        function nearDapConfigMessage(target) {
            const button = target?.closest?.("button.probe-near-dap-config");
            if (!button || button.disabled) return null;
            return {
                type: "configureNearDap",
                deviceId: button.dataset.deviceId || "",
                port: button.dataset.port || "",
                transportKind: button.dataset.transportKind || ""
            };
        }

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

        function updateBackendText(native) {
            const backendValue = mcuConfigSection?.querySelector(`${backendRow} small`);
            if (!backendValue) return;
            const formatted = state.nearDap.active
                ? formatNearDapBackend(state.nearDap)
                : native
                  ? "probe-rs"
                  : "OpenOCD";
            backendValue.textContent = formatted;
            backendValue.title = formatted;
        }

        function renderBackend(message, busy = state.busy) {
            if (!message) return;
            state.lastBackend = message;
            const native = message.backend === "probe-rs";
            state.nearDap = resolveNearDap(message);
            updateBackendText(native);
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
            const addNotice = (area, reason, action) => {
                const id = `backend-notice-${area}-${reason}`;
                next.set(id, { area, reason, action });
                return id;
            };
            for (const [feature, featureArea, selector] of FEATURE_CONTROLS) {
                const capability = message.capabilities?.[feature];
                const reason = capability?.reason;
                const area = CONFIG_REASONS.has(reason) ? "config" : featureArea;
                const id = reason && addNotice(area, reason, capability.action);
                const canStop = message.pending && (feature === "rtt" || feature === "sampling");
                describeControls(selector, canStop ? "" : id);
            }
            if (message.pending) addNotice("config", "backend.switchPending");
            else if (message.legacy) addNotice("config", "backend.legacy");
            for (const [id, { area }] of state.notices) if (!next.has(id)) clearNotice(area, id);
            for (const [id, { area, reason, action }] of next) {
                if (state.notices.has(id) && state.notices.get(id).action === action && state.busy === busy) continue;
                const button = NOTICE_ACTIONS[action];
                setNotice(area, id, {
                    level: "info",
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

        function rerenderLanguage() {
            if (state.lastBackend) {
                updateBackendText(state.lastBackend.backend === "probe-rs");
            } else if (state.nearDap.active) {
                updateBackendText(false);
            }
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
                ...(state.nearDap.active ? [] : ["mcu-vscode.selectDebugger"]),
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
                const probe = state.nearDap.active
                    ? `Near-DAP · ${t(`neardap.modeShort.${state.nearDap.mode}`)}`
                    : configName(".debugger-config-row");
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
            render: rerenderLanguage,
            renderSummary: renderConfigSummary,
            showDebugger: showDebuggerConfig,
            describeNearDapCard,
            describeAbsentNearDap,
            createNearDapConfigButton,
            probeCard,
            createAbsentProbeCard,
            createDeviceProbeCard,
            syncNearDapButtons,
            nearDapConfigMessage
        };
    }
    return { create };
})();
