"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeBootloaderView = factory();
})(globalThis, function () {
    const esc = (value) =>
        String(value ?? "").replace(
            /[&<>"']/g,
            (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]
        );

    const CHEVRON_SVG =
        '<svg class="dep-select-chevron" viewBox="0 0 16 16" aria-hidden="true">' +
        '<path d="m4.5 6.2 3.5 3.6 3.5-3.6"/>' +
        "</svg>";

    function basename(filePath) {
        return (
            String(filePath || "")
                .split(/[\\/]/)
                .pop() || String(filePath || "")
        );
    }

    function fallbackBars(active) {
        const bars = [];
        if (active.hasBootloader && active.bootloaderRange) {
            const match = String(active.bootloaderRange).match(/^(.*?)\s*\(([^()]+)\)\s*$/);
            bars.push({
                id: "bootloader",
                kind: "bootloader",
                addressRange: match ? match[1].trim() : active.bootloaderRange,
                usedBytes: null,
                capacityBytes: null,
                percent: null,
                usedText: "",
                capacityText: match ? match[2].trim() : "",
                overflow: false,
                protectOnly: !active.hasBootloaderFile,
                missing: false
            });
        }
        if (active.mode === "external" && active.loaderRange) {
            const match = String(active.loaderRange).match(/^(.*?)\s*\(([^()]+)\)\s*$/);
            bars.push({
                id: "externalFlash",
                kind: "external",
                addressRange: match ? match[1].trim() : active.loaderRange,
                usedBytes: null,
                capacityBytes: null,
                percent: null,
                usedText: "",
                capacityText: match ? match[2].trim() : "",
                overflow: false,
                protectOnly: false,
                missing: false
            });
        }
        return bars;
    }

    const CAP_ACTIONS = {
        selectChip: { labelKey: "native.pickChip", command: "mcu-vscode.selectProbeRsChip" },
        switchToOpenOcd: { labelKey: "backend.switchToOpenOcd", command: "mcu-vscode.switchToOpenOcd" },
        configureTransport: { labelKey: "backend.configureTransport", command: "mcu-vscode.configureTransport" },
        configureHelper: { labelKey: "sb.selectPath", command: "mcu-vscode.configureHelper" },
        installHelper: { labelKey: "sb.selectPath", command: "mcu-vscode.configureHelper" },
        stopProbeSession: { labelKey: "sb.stop", command: "mcu-vscode.stopProbeSession" }
    };

    function create({ api, t, flashNotices }) {
        const bar = document.getElementById("deploymentBar");
        const block = document.getElementById("bootloaderBlock");
        let lastState = null;
        let backendCaps = null;
        let busy = false;
        function post(message) {
            if (api && typeof api.postMessage === "function") api.postMessage(message);
        }

        function activeProfile(state) {
            if (!state || !state.activeProfileId || !Array.isArray(state.profiles)) return null;
            return state.profiles.find((p) => p.id === state.activeProfileId) || null;
        }

        function capabilityIssue(mode) {
            if (!backendCaps) return null;
            const dep = backendCaps.flashDeployment;
            if (dep && dep.state && dep.state !== "available") return dep;
            if (mode === "external") {
                const ext = backendCaps.externalFlash;
                if (ext && ext.state && ext.state !== "available") return ext;
            }
            return null;
        }

        function capabilityNotice(issue, mode) {
            if (!issue) return null;
            const reason = issue.reason || (mode === "external" ? "deployment.externalBackend" : "deployment.backend");
            const action = typeof issue.action === "object" ? issue.action : CAP_ACTIONS[issue.action];
            const label = action?.labelKey ? { key: action.labelKey } : action?.label;
            return {
                level: "warning",
                dismissible: false,
                text: { key: reason },
                actions: action?.command && label ? [{ label, command: action.command, disabled: busy }] : []
            };
        }

        function partitionNotice(state) {
            const issue = state.storageBars?.find((item) => item.partitionIssue)?.partitionIssue;
            const range = state.storageBars?.find((item) => item.bootOverlap)?.bootOverlap;
            if (
                range &&
                (!issue || issue.key === "deployment.sharedSector" || issue.key === "deployment.singleSector")
            ) {
                return {
                    id: "deployment-overlap",
                    key: "deployment.bootProtected",
                    title: { key: "deployment.uiBarOverlap" },
                    text: {
                        key:
                            issue?.key === "deployment.singleSector"
                                ? "deployment.uiSingleSectorOverlap"
                                : "deployment.uiBootOverlap",
                        params: { range }
                    }
                };
            }
            if (issue)
                return {
                    id: "deployment-partition",
                    key: issue.key,
                    title: { key: "deployment.uiPartitionIssue" },
                    text: issue
                };
            return null;
        }

        function syncNotices(state, active, partition) {
            const enabled = active || state?.enabled;
            const mode = active?.mode || state?.activeMode || "internal";
            let notice = null;
            if (state?.trustedWorkspace === false) {
                notice = { level: "info", text: { key: "deployment.trust" } };
            } else if (enabled && state.error) {
                notice = { level: "error", text: state.error };
            } else if (enabled && !active) {
                notice = { level: "warning", text: { key: "deployment.profileRequired" } };
            } else if (active?.loaderError) {
                notice = { level: "error", title: { key: "deployment.uiBarError" }, text: active.loaderError };
            }
            flashNotices.set("deployment-state", notice && { ...notice, dismissible: false });
            flashNotices.set(
                "deployment-backend",
                enabled && !state.error ? capabilityNotice(capabilityIssue(mode), mode) : null
            );
            for (const id of ["deployment-overlap", "deployment-partition"]) {
                if (partition?.id !== id) {
                    flashNotices.clear(id);
                    continue;
                }
                const previous = flashNotices.get(id);
                if (
                    previous?.profileId === active.id &&
                    JSON.stringify(previous.text) === JSON.stringify(partition.text)
                )
                    continue;
                flashNotices.set(id, {
                    profileId: active.id,
                    level: "error",
                    title: partition.title,
                    text: partition.text,
                    dismissible: false
                });
            }
        }

        function flashScope(active, includeBoot) {
            if (includeBoot) return t("deployment.uiBarOverwrite");
            if (active.extraImageCount) return t("deployment.uiBarExtras", { count: active.extraImageCount });
            return t(active.mode === "external" ? "deployment.uiBarExternal" : "deployment.uiBarApp");
        }

        function renderBar(state, active, partition) {
            if (!bar) return;
            if (!state || !active) {
                bar.hidden = true;
                bar.className = "deployment-bar";
                bar.textContent = "";
                return;
            }
            const includeBoot = state.includeBootloader === true && active.hasBootloaderFile;
            const external = active.mode === "external";
            const capIssue = capabilityIssue(active.mode);
            const needsTrust = external && !active.loaderTrusted && !active.loaderError;
            const hasErr = partition || active.loaderError || state.error;
            const tone = hasErr ? "err" : capIssue || includeBoot || needsTrust ? "warn" : "ready";
            let statusText = flashScope(active, includeBoot);
            if (hasErr) statusText = t("deployment.uiCheckConfig");
            else if (capIssue) statusText = t("deployment.uiBarUnsupported");
            else if (needsTrust) statusText = t("deployment.uiBarUntrusted");

            bar.hidden = false;
            bar.className = `deployment-bar is-${tone}`;
            bar.innerHTML =
                `<i class="deployment-bar-dot is-${tone}" aria-hidden="true"></i>` +
                `<span class="deployment-bar-name" title="${esc(active.name)}">${esc(active.name)}</span>` +
                (statusText ? `<span class="deployment-bar-state is-${tone}">${esc(statusText)}</span>` : "") +
                `<button type="button" class="deployment-bar-exit" id="deploymentBarExit" title="${esc(t("deployment.uiBackSingleElf"))}" aria-label="${esc(t("deployment.uiBackSingleElf"))}"${busy ? " disabled" : ""}>×</button>`;

            const exitBtn = bar.querySelector("#deploymentBarExit");
            if (exitBtn) {
                exitBtn.onclick = () => {
                    post({ type: "deploymentSetEnabled", enabled: false });
                };
            }
        }

        function renderStorageBars(state, active) {
            const bars =
                Array.isArray(state.storageBars) && state.storageBars.length ? state.storageBars : fallbackBars(active);
            if (!bars.length) return "";
            const includeBoot = state.includeBootloader === true && active.hasBootloaderFile;
            const rows = bars.map((item) => {
                const isBoot = item.kind === "bootloader";
                const title = isBoot
                    ? t("deployment.uiBarBootLabel")
                    : item.kind === "external"
                      ? t("deployment.uiBarExternalLabel")
                      : t("deployment.uiBarInternalAppLabel");
                const subTag = isBoot
                    ? item.protectOnly
                        ? t("deployment.uiBootProtectOnly")
                        : t(includeBoot ? "deployment.uiBootOverwrite" : "deployment.uiBootProtected")
                    : "";
                const toneClass = item.overflow ? " is-overflow" : isBoot && includeBoot ? " is-warn" : "";
                const pctNum = typeof item.percent === "number" && Number.isFinite(item.percent) ? item.percent : null;
                const fillWidth = pctNum !== null ? Math.min(100, Math.max(0, pctNum)) : 0;
                const rightPrimary =
                    pctNum !== null
                        ? `${pctNum.toFixed(1)}%`
                        : item.missing
                          ? t("deployment.uiImageMissing")
                          : item.usedText || item.capacityText || "";
                const rightSecondary =
                    item.usedText && item.capacityText
                        ? `${item.usedText} / ${item.capacityText}`
                        : item.capacityText || item.usedText || "";
                const tip = [title, item.addressRange, rightSecondary].filter(Boolean).join(" · ");
                return (
                    `<div class="dep-usage-bar${toneClass}" title="${esc(tip)}">` +
                    `<div class="dep-usage-fill" style="width:${fillWidth}%"></div>` +
                    '<div class="dep-usage-row top">' +
                    '<span class="dep-usage-title">' +
                    `<strong>${esc(title)}</strong>` +
                    (subTag ? `<span class="dep-usage-tag">${esc(subTag)}</span>` : "") +
                    "</span>" +
                    `<span class="dep-usage-pct">${esc(rightPrimary)}</span>` +
                    "</div>" +
                    '<div class="dep-usage-row bottom">' +
                    `<code class="dep-usage-addr">${esc(item.addressRange)}</code>` +
                    (rightSecondary ? `<span class="dep-usage-size">${esc(rightSecondary)}</span>` : "") +
                    "</div>" +
                    "</div>"
                );
            });
            return `<div class="dep-usage-list">${rows.join("")}</div>`;
        }

        function renderLoaderBox(active) {
            if (active.mode !== "external") return "";
            const loaderLabel = basename(active.loaderFile) || active.loaderName;
            if (active.loaderError) {
                return (
                    '<div class="dep-loader-box is-err">' +
                    '<div class="dep-loader-top">' +
                    '<i class="live-state err" aria-hidden="true"></i>' +
                    `<code class="dep-loader-file" title="${esc(active.loaderFile)}">${esc(loaderLabel)}</code>` +
                    "</div>" +
                    "</div>"
                );
            }
            if (active.loaderTrusted) {
                const tip = active.loaderBoundUid ? `UID ${active.loaderBoundUid}` : active.loaderSha256Short;
                return (
                    '<div class="dep-loader-box">' +
                    '<div class="dep-loader-top">' +
                    '<i class="live-state on" aria-hidden="true"></i>' +
                    '<div class="dep-loader-copy">' +
                    `<code class="dep-loader-file" title="${esc(active.loaderFile)}">${esc(loaderLabel)}</code>` +
                    `<small title="${esc(tip)}">${esc(t("deployment.uiTrustedReady"))}</small>` +
                    "</div>" +
                    `<button class="mini" type="button" data-dep-action="revokeTrust"${busy ? " disabled" : ""}>${esc(t("deployment.uiRevokeTrust"))}</button>` +
                    "</div>" +
                    "</div>"
                );
            }
            return (
                '<div class="dep-loader-box is-warn">' +
                '<div class="dep-loader-top">' +
                '<i class="live-state busy" aria-hidden="true"></i>' +
                '<div class="dep-loader-copy">' +
                `<code class="dep-loader-file" title="${esc(active.loaderFile)}">${esc(loaderLabel)}</code>` +
                `<small>${esc(t("deployment.uiTrustNeeded"))}</small>` +
                "</div>" +
                `<button class="mini primary" type="button" data-dep-action="trustLoader"${busy ? " disabled" : ""}>${esc(t("deployment.uiTrustNow"))}</button>` +
                "</div>" +
                "</div>"
            );
        }

        function renderDebugStrategy(state) {
            const strategies = [
                ["deployThenReset", t("deployment.uiStrategyDeployShort"), t("deployment.uiStrategyDeployDesc")],
                ["ramDirectLoad", t("deployment.uiStrategyRamShort"), t("deployment.uiStrategyRamDesc")],
                ["noDownload", t("deployment.uiStrategyNoDownloadShort"), t("deployment.uiStrategyNoDownloadDesc")]
            ];
            const current = strategies.find(([id]) => id === state.debugStrategy) || strategies[0];
            const buttons = strategies
                .map(
                    ([id, label, desc]) =>
                        `<button type="button" role="radio" class="dep-seg-btn${current[0] === id ? " is-active" : ""}" ` +
                        `data-dep-strategy="${id}" aria-checked="${current[0] === id ? "true" : "false"}" ` +
                        `title="${esc(desc)}"${busy ? " disabled" : ""}>${esc(label)}</button>`
                )
                .join("");
            return (
                '<div class="dep-strategy">' +
                '<div class="dep-strategy-head">' +
                `<span>${esc(t("deployment.uiDebugStrategy"))}</span>` +
                `<small>${esc(current[2])}</small>` +
                "</div>" +
                `<div class="dep-segmented" id="deploymentDebugStrategy" role="radiogroup" aria-label="${esc(t("deployment.uiDebugStrategy"))}">${buttons}</div>` +
                "</div>"
            );
        }

        function renderEmptyMode(state, mode) {
            const isExt = mode === "external";
            const action = isExt ? "wizardExternal" : "wizardInternal";
            const title = t(isExt ? "deployment.uiSetupExternal" : "deployment.uiSetupInternal");
            const desc = t(isExt ? "deployment.uiSetupExternalDesc" : "deployment.uiSetupInternalDesc");
            const detected =
                isExt && state.candidateLoaders > 0
                    ? `<span class="tag">${esc(t("deployment.uiLoaderDetected", { count: state.candidateLoaders }))}</span>`
                    : "";
            return (
                '<div class="dep-empty-box">' +
                '<div class="dep-empty-head">' +
                `<strong>${esc(title)}</strong>` +
                detected +
                "</div>" +
                '<div class="dep-empty-foot">' +
                `<small>${esc(desc)}</small>` +
                `<button class="mini primary" type="button" data-dep-action="${action}"${busy ? " disabled" : ""}>${esc(t("deployment.uiAddProfile"))}</button>` +
                "</div>" +
                "</div>"
            );
        }

        function renderBlock(state, active) {
            if (!block) return;
            const enabled = Boolean(active || state?.enabled);
            const currentMode = active?.mode || state?.activeMode || "internal";
            const header =
                '<div class="other-block-head bootloader-master-head">' +
                `<strong id="bootloaderBlockTitle">${esc(t("deployment.uiTitle"))}</strong>` +
                `<span class="tag">${esc(t("deployment.uiExperimental"))}</span>`;
            if (state?.trustedWorkspace === false) {
                block.innerHTML = header + "</div>";
                return;
            }

            const masterHead =
                header +
                `<button type="button" role="switch" id="deploymentEnabledToggle" class="agent-toggle status-ready" aria-checked="${enabled ? "true" : "false"}" aria-labelledby="bootloaderBlockTitle" title="${esc(t("deployment.uiMasterToggleTitle"))}"${busy ? " disabled" : ""}><span></span></button>` +
                "</div>";

            if (!state || !enabled) {
                block.innerHTML = masterHead;
                bindControls();
                return;
            }

            if (state.error) {
                const recover = state.profiles?.length
                    ? `<button class="mini" type="button" data-dep-action="pickProfile"${busy ? " disabled" : ""}>${esc(t("deployment.uiReselect"))}</button>`
                    : "";
                block.innerHTML =
                    masterHead +
                    '<div class="dep-footer">' +
                    recover +
                    `<button class="mini" type="button" data-dep-action="openConfig"${busy ? " disabled" : ""}>${esc(t("deployment.uiEditConfig"))}</button>` +
                    `<button class="mini" type="button" data-dep-action="wizard"${busy ? " disabled" : ""}>${esc(t("deployment.uiAddProfile"))}</button>` +
                    "</div>";
                bindControls();
                return;
            }

            const modeSlider =
                `<div class="dep-segmented dep-mode-slider" id="deploymentModeSlider" role="radiogroup" aria-label="${esc(t("deployment.uiTitle"))}">` +
                `<button type="button" role="radio" class="dep-seg-btn${currentMode === "internal" ? " is-active" : ""}" data-dep-mode="internal" aria-checked="${currentMode === "internal" ? "true" : "false"}"${busy ? " disabled" : ""}>${esc(t("deployment.uiModeInternalTab"))}</button>` +
                `<button type="button" role="radio" class="dep-seg-btn${currentMode === "external" ? " is-active" : ""}" data-dep-mode="external" aria-checked="${currentMode === "external" ? "true" : "false"}"${busy ? " disabled" : ""}>${esc(t("deployment.uiModeExternalTab"))}</button>` +
                "</div>";

            const modeProfiles = (state.profiles || []).filter((p) => p.mode === currentMode);
            let detailsHtml = "";

            if (!active || active.mode !== currentMode) {
                detailsHtml = renderEmptyMode(state, currentMode);
            } else {
                const profilePicker =
                    modeProfiles.length > 1
                        ? '<div class="dep-select-wrap">' +
                          `<select id="deploymentProfileSelect" class="dep-select" aria-label="${esc(t("deployment.uiProfileRow"))}"${busy ? " disabled" : ""}>` +
                          modeProfiles
                              .map(
                                  (p) =>
                                      `<option value="${esc(p.id)}"${p.id === active.id ? " selected" : ""}>${esc(p.name)}</option>`
                              )
                              .join("") +
                          "</select>" +
                          CHEVRON_SVG +
                          "</div>"
                        : "";

                const includeBoot = state.includeBootloader === true && active.hasBootloaderFile;
                const appRow =
                    '<div class="dep-meta-line">' +
                    `<span>${esc(t("deployment.uiAppImage"))}</span>` +
                    `<code title="${esc(active.appFile)}">${esc(basename(active.appFile))}</code>` +
                    "</div>";

                const bootToggleRow = active.hasBootloaderFile
                    ? '<div class="dep-boot-toggle">' +
                      '<div class="dep-boot-copy">' +
                      `<span id="deploymentIncludeBootLabel">${esc(t("deployment.uiIncludeBoot"))}</span>` +
                      `<small>${esc(t("deployment.uiIncludeBootOnce"))}</small>` +
                      "</div>" +
                      `<button type="button" role="switch" id="deploymentIncludeBootloader" class="agent-toggle status-ready${includeBoot ? " warn-on" : ""}" aria-checked="${includeBoot ? "true" : "false"}" aria-labelledby="deploymentIncludeBootLabel" title="${esc(t("deployment.uiIncludeBootTitle"))}"${busy ? " disabled" : ""}><span></span></button>` +
                      "</div>"
                    : "";

                const footer =
                    '<div class="dep-footer">' +
                    `<button class="mini" type="button" data-dep-action="preview"${busy ? " disabled" : ""}>${esc(t("deployment.uiPreview"))}</button>` +
                    `<button class="mini" type="button" data-dep-action="openConfig"${busy ? " disabled" : ""}>${esc(t("deployment.uiEditConfig"))}</button>` +
                    `<button class="mini" type="button" data-dep-action="wizard"${busy ? " disabled" : ""}>${esc(t("deployment.uiAddProfile"))}</button>` +
                    "</div>";

                detailsHtml =
                    profilePicker +
                    renderStorageBars(state, active) +
                    appRow +
                    renderLoaderBox(active) +
                    bootToggleRow +
                    renderDebugStrategy(state) +
                    footer;
            }

            block.innerHTML = masterHead + '<div class="dep-body">' + modeSlider + detailsHtml + "</div>";
            bindControls();
        }

        function bindControls() {
            if (!block) return;
            const masterToggle = block.querySelector("#deploymentEnabledToggle");
            if (masterToggle) {
                masterToggle.onclick = () => {
                    post({
                        type: "deploymentSetEnabled",
                        enabled: masterToggle.getAttribute("aria-checked") !== "true"
                    });
                };
            }
            block.querySelectorAll("[data-dep-mode]").forEach((btn) => {
                btn.onclick = () => post({ type: "deploymentSelectMode", mode: btn.dataset.depMode });
            });
            const profileSelect = block.querySelector("#deploymentProfileSelect");
            if (profileSelect) {
                profileSelect.onchange = () =>
                    post({ type: "deploymentSelectProfile", profileId: profileSelect.value });
            }
            const bootToggle = block.querySelector("#deploymentIncludeBootloader");
            if (bootToggle) {
                bootToggle.onclick = () => {
                    const next = bootToggle.getAttribute("aria-checked") !== "true";
                    post({ type: "deploymentSetIncludeBootloader", enabled: next });
                };
            }
            block.querySelectorAll("[data-dep-strategy]").forEach((btn) => {
                btn.onclick = () => post({ type: "deploymentSetDebugStrategy", strategy: btn.dataset.depStrategy });
            });
            block.querySelectorAll("[data-dep-action]").forEach((btn) => {
                btn.onclick = () => post({ type: "deploymentAction", action: btn.dataset.depAction });
            });
        }

        function render() {
            const active = activeProfile(lastState);
            const partition = active && partitionNotice(lastState);
            syncNotices(lastState, active, partition);
            renderBar(lastState, active, partition);
            renderBlock(lastState, active);
        }

        return {
            receive(message) {
                lastState = message || null;
                render();
            },
            mergePartitionError(notice) {
                if (!notice?.error || notice.titleKey === "deployment.wizardFailed" || !activeProfile(lastState))
                    return false;
                const partition = partitionNotice(lastState);
                if (!partition || partition.key !== notice.error.key) return false;
                const card = flashNotices.get(partition.id);
                if (!card) return false;
                flashNotices.set(partition.id, { ...card, diagnostic: notice.error.diagnostic });
                return true;
            },
            onBackend(backend) {
                backendCaps = backend?.capabilities || null;
                render();
            },
            setBusy(nextBusy) {
                const value = Boolean(nextBusy);
                if (value === busy) return;
                busy = value;
                render();
            },
            render
        };
    }

    return { create };
});
