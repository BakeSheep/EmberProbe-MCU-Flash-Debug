"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeKittyLinkView = factory();
})(globalThis, function () {
    function create({ document, api, t, uiState, onActiveSlotChange }) {
        const probeConfig = document.getElementById("probeConfig");
        const noticeGlobal = document.getElementById("noticeGlobal");
        if (probeConfig && noticeGlobal) noticeGlobal.after(probeConfig);

        let section = document.getElementById("kittyLinkSection");
        if (!section) {
            section = document.createElement("details");
            section.id = "kittyLinkSection";
            section.className = "config-card kittylink-card";
            section.open = true;
            section.innerHTML = `
                <summary>
                  <span class="config-title" data-i18n="kitty.title">${t("kitty.title")}</span>
                  <span class="config-summary" id="kittyLinkSummary" data-i18n="kitty.stopped">${t("kitty.stopped")}</span>
                </summary>
                <div class="kittylink-panel">
                  <div class="kittylink-status">
                    <i id="kittyLinkStatusDot" class="kittylink-dot"></i>
                    <span id="kittyLinkStatusText" data-i18n="kitty.stopped">${t("kitty.stopped")}</span>
                    <button id="kittyLinkRefresh" class="probe-more-button" type="button" data-i18n-title="kitty.refresh" title="${t(
                        "kitty.refresh"
                    )}" aria-label="${t("kitty.refresh")}">↻</button>
                  </div>
                  <div id="kittyLinkError" class="kittylink-error" role="alert" hidden></div>
                  <div class="kittylink-group kittylink-slots-group">
                    <div class="kittylink-group-title" id="kittyLinkSlotsTitle">${t("kitty.slotsIdleTitle")}</div>
                    <div id="kittyLinkSlotList" class="kittylink-slot-list"></div>
                  </div>
                  <div class="kittylink-group">
                    <div class="kittylink-group-title" data-i18n="kitty.gatewaySection">${t("kitty.gatewaySection")}</div>
                    <div class="kittylink-action-grid">
                      <button id="kittyLinkStartGateway" class="mini primary" type="button" data-command="emberprobe.kittyLink.startGateway" data-i18n="kitty.startGateway">${t(
                          "kitty.startGateway"
                      )}</button>
                      <button id="kittyLinkStopGateway" class="mini" type="button" data-command="emberprobe.kittyLink.stopGateway" data-i18n="kitty.stopGateway">${t(
                          "kitty.stopGateway"
                      )}</button>
                    </div>
                    <div class="kittylink-gateway-info">
                      <div class="kittylink-address-row">
                        <div id="kittyLinkGatewayAddress" class="kittylink-gateway-address"></div>
                        <button id="kittyLinkCopyAddress" class="mini" type="button" data-i18n="kitty.copyAddress">${t(
                            "kitty.copyAddress"
                        )}</button>
                      </div>
                      <div class="kittylink-pair-row">
                        <label for="kittyLinkPairCode" data-i18n="kitty.fixedCode">${t("kitty.fixedCode")}</label>
                        <input id="kittyLinkPairCode" type="text" inputmode="numeric" maxlength="6" data-i18n-ph="kitty.fixedCodePlaceholder" placeholder="${t(
                            "kitty.fixedCodePlaceholder"
                        )}">
                        <button id="kittyLinkSetPairCode" class="mini" type="button" data-i18n="kitty.applyPairCode">${t(
                            "kitty.applyPairCode"
                        )}</button>
                      </div>
                      <button id="kittyLinkRevokeTrusted" class="mini" type="button" data-i18n="kitty.revokeTrusted">${t(
                          "kitty.revokeTrusted"
                      )}</button>
                    </div>
                  </div>
                  <div class="kittylink-group">
                    <div class="kittylink-group-title" data-i18n="kitty.receiverSection">${t(
                        "kitty.receiverSection"
                    )}</div>
                    <div class="kittylink-action-grid">
                      <button class="mini primary" type="button" data-command="emberprobe.kittyLink.addReceiver" data-i18n="kitty.addReceiver">${t(
                          "kitty.addReceiver"
                      )}</button>
                      <button id="kittyLinkConnectAll" class="mini" type="button" data-i18n="kitty.connectAll">${t(
                          "kitty.connectAll"
                      )}</button>
                      <button id="kittyLinkBuildAndFlashAll" class="mini primary" type="button" data-i18n="kitty.buildAndFlashAll">${t(
                          "kitty.buildAndFlashAll"
                      )}</button>
                      <button class="mini" type="button" data-command="emberprobe.kittyLink.renameReceiver" data-i18n="kitty.renameReceiver">${t(
                          "kitty.renameReceiver"
                      )}</button>
                      <button class="mini" type="button" data-command="emberprobe.kittyLink.clearReceiver" data-i18n="kitty.clearReceiver">${t(
                          "kitty.clearReceiver"
                      )}</button>
                    </div>
                  </div>
                  <details id="kittyLinkRemoteDetails" class="kittylink-remote">
                    <summary data-i18n="kitty.remoteSection">${t("kitty.remoteSection")}</summary>
                    <div class="kittylink-action-grid">
                      <button id="kittyLinkConnect" class="mini primary" type="button" data-i18n="kitty.connect">${t(
                          "kitty.connect"
                      )}</button>
                      <button id="kittyLinkLoginGateway" class="mini" type="button" data-i18n="kitty.loginGateway">${t(
                          "kitty.loginGateway"
                      )}</button>
                      <button id="kittyLinkDisconnect" class="mini" type="button" data-command="emberprobe.kittyLink.disconnect" data-i18n="kitty.disconnect">${t(
                          "kitty.disconnect"
                      )}</button>
                    </div>
                  </details>
                  <div class="kittylink-group">
                    <div class="kittylink-group-title" data-i18n="kitty.uartSection">${t("kitty.uartSection")}</div>
                    <div class="kittylink-uart-info">
                      <div id="kittyLinkUartText" class="kittylink-uart-text">${t("kitty.uartOffline")}</div>
                      <div id="kittyLinkUartEndpoint" class="kittylink-uart-endpoint"></div>
                    </div>
                    <div class="kittylink-action-grid">
                      <button id="kittyLinkVirtualCom" class="mini" type="button" data-command="emberprobe.kittyLink.virtualCom" data-i18n="kitty.virtualCom">${t(
                          "kitty.virtualCom"
                      )}</button>
                      <button id="kittyLinkCopyCom" class="mini" type="button" data-i18n="kitty.copyCom">${t(
                          "kitty.copyCom"
                      )}</button>
                      <button id="kittyLinkConfigureUart" class="mini" type="button" data-command="emberprobe.kittyLink.configureUart" data-i18n="kitty.configureUart">${t(
                          "kitty.configureUart"
                      )}</button>
                    </div>
                  </div>
                </div>`;
            section.querySelectorAll("[data-command]").forEach((button) => button.setAttribute("data-config-free", ""));
            if (probeConfig) probeConfig.after(section);
            else document.getElementById("mcuConfigSection")?.before(section);

            // 将接收端槽位列表置顶到烧录键(.primary-actions)正上方，切换接收端后直接点烧录
            const slotsGroup = section.querySelector(".kittylink-slots-group");
            const flashSection = document.getElementById("flashDebugSection");
            const primaryActions = flashSection?.querySelector(".primary-actions");
            if (slotsGroup && primaryActions) {
                slotsGroup.classList.add("kittylink-slots-above-flash");
                primaryActions.before(slotsGroup);
            }
        }

        const summary = document.getElementById("kittyLinkSummary");
        const statusDot = document.getElementById("kittyLinkStatusDot");
        const statusText = document.getElementById("kittyLinkStatusText");
        const errorBox = document.getElementById("kittyLinkError");
        const refresh = document.getElementById("kittyLinkRefresh");
        const start = document.getElementById("kittyLinkStartGateway");
        const stop = document.getElementById("kittyLinkStopGateway");
        const copyAddress = document.getElementById("kittyLinkCopyAddress");
        const slotsTitle = document.getElementById("kittyLinkSlotsTitle");
        const remoteDetails = document.getElementById("kittyLinkRemoteDetails");
        const connectGateway = document.getElementById("kittyLinkConnect");
        const loginGateway = document.getElementById("kittyLinkLoginGateway");
        const disconnect = document.getElementById("kittyLinkDisconnect");
        const connectAll = document.getElementById("kittyLinkConnectAll");
        const buildAndFlashAll = document.getElementById("kittyLinkBuildAndFlashAll");
        const slotList = document.getElementById("kittyLinkSlotList");
        const gatewayAddress = document.getElementById("kittyLinkGatewayAddress");
        const pairCode = document.getElementById("kittyLinkPairCode");
        const setPairCode = document.getElementById("kittyLinkSetPairCode");
        const revokeTrusted = document.getElementById("kittyLinkRevokeTrusted");
        const uartText = document.getElementById("kittyLinkUartText");
        const uartEndpoint = document.getElementById("kittyLinkUartEndpoint");
        const copyCom = document.getElementById("kittyLinkCopyCom");
        let last = uiState.sidebarStatus?.kittyLink || null;
        let pendingSlot = null;
        let buildingSlot = null;
        let lastError = "";

        function renderSlots(status) {
            if (!slotList) return;
            const slots = Array.isArray(status.slots) ? status.slots : [];
            if (!slots.length) {
                const empty = document.createElement("div");
                empty.className = "kittylink-slot-empty";
                empty.textContent = t("kitty.noReceivers");
                slotList.replaceChildren(empty);
                return;
            }
            const rows = slots.map((slot) => {
                const activeSlots = Array.isArray(status.activeSlots)
                    ? status.activeSlots.map((entry) => Number(entry.slot))
                    : status.connected
                      ? [status.slot]
                      : [];
                const ownedBySelf = activeSlots.includes(slot.slot);
                const primaryBySelf = status.connected === true && status.slot === slot.slot;
                const queuedBySelf = status.queued === true && status.queuedSlot === slot.slot;
                const waitingElsewhere = status.queued === true && !queuedBySelf;
                const otherBusy = slot.busy === true && !ownedBySelf && !queuedBySelf;
                const pending = pendingSlot === slot.slot && !ownedBySelf;
                const button = document.createElement("button");
                button.type = "button";
                button.className =
                    "kittylink-slot-row" +
                    (ownedBySelf
                        ? " selected owned"
                        : queuedBySelf
                          ? " selected queued"
                          : pending
                            ? " connecting"
                            : otherBusy
                              ? " busy"
                              : slot.online
                                ? " online"
                                : slot.scanVerified === false
                                  ? " unknown"
                                  : " offline");
                button.disabled =
                    pending ||
                    waitingElsewhere ||
                    (!ownedBySelf && !queuedBySelf && slot.scanVerified !== false && slot.online !== true);
                const main = document.createElement("span");
                main.className = "kittylink-slot-name";
                main.textContent = `槽位 ${slot.slot} · ${slot.alias || `接收端 ${slot.slot}`}`;
                if (slot.binding?.label) {
                    const badge = document.createElement("span");
                    badge.className = "kittylink-slot-binding";
                    badge.textContent = slot.binding.label;
                    badge.title = slot.binding.elf || slot.binding.label;
                    main.append(badge);
                }
                const meta = document.createElement("span");
                meta.className = "kittylink-slot-meta";
                const isBuilding = buildingSlot === slot.slot;
                const state = isBuilding
                    ? t("kitty.buildingFlashing")
                    : pending
                      ? t("kitty.connecting")
                      : ownedBySelf
                        ? t("kitty.connected")
                        : queuedBySelf
                          ? t("kitty.queuedPosition", {
                                position: status.queuePosition || slot.waitingClients || 1
                            })
                          : otherBusy
                            ? t("kitty.otherBusy")
                            : slot.online
                              ? t("kitty.online")
                              : slot.scanVerified === false
                                ? t("kitty.unknown")
                                : t("kitty.offline");
                const rssi = slot.online && Number.isFinite(slot.rssi) && slot.rssi > -128 ? ` · ${slot.rssi} dBm` : "";
                const waiting =
                    otherBusy && Number(slot.waitingClients) > 0
                        ? ` · ${t("kitty.waitingClients", { count: Number(slot.waitingClients) })}`
                        : "";
                meta.textContent = `${state}${waiting}${rssi}`;
                button.append(main, meta);
                button.onclick = () => {
                    if (button.disabled) return;
                    if (ownedBySelf && !primaryBySelf) {
                        api?.postMessage({ type: "kittyLinkDisconnectSlot", slot: slot.slot });
                        return;
                    }
                    if (ownedBySelf || queuedBySelf) {
                        api?.postMessage({ type: "kittyLinkDisconnect" });
                        return;
                    }
                    pendingSlot = slot.slot;
                    lastError = "";
                    render(last);
                    api?.postMessage({ type: "kittyLinkConnectSlot", slot: slot.slot });
                };
                if (!slot.binding) return button;
                const item = document.createElement("div");
                item.className = "kittylink-slot-item";
                const flashBtn = document.createElement("button");
                flashBtn.type = "button";
                flashBtn.className = "mini primary kittylink-slot-flash";
                flashBtn.textContent = t("kitty.buildAndFlash");
                flashBtn.title = t("kitty.buildAndFlashTitle", { label: slot.binding.label || slot.binding.key });
                flashBtn.disabled = isBuilding || (!ownedBySelf && slot.online !== true);
                flashBtn.onclick = (event) => {
                    event.stopPropagation();
                    if (flashBtn.disabled) return;
                    buildingSlot = slot.slot;
                    lastError = "";
                    render(last);
                    api?.postMessage({ type: "kittyLinkBuildAndFlashSlot", slot: slot.slot });
                };
                item.append(button, flashBtn);
                return item;
            });
            slotList.replaceChildren(...rows);
        }

        function render(message) {
            const status = message || last || { gatewayRunning: false, connected: false, slots: [] };
            last = status;
            uiState.sidebarStatus ||= {};
            uiState.sidebarStatus.kittyLink = status;
            api?.setState?.(uiState);
            if (
                (status.connected && status.slot === pendingSlot) ||
                (status.queued && status.queuedSlot === pendingSlot)
            ) {
                pendingSlot = null;
            }

            const connected = status.connected === true;
            const queued = status.queued === true;
            const activeSlots = Array.isArray(status.activeSlots) ? status.activeSlots : [];
            const gatewayRunning = status.gatewayRunning === true;
            const pairingCode = status.gateway?.pairingCode || "";
            const text = connected
                ? status.openOcdReady === false
                    ? t("kitty.backendUnsupported", {
                          backend: status.backendDisplayName || status.backendId || "?"
                      })
                    : activeSlots.length > 1
                      ? t("kitty.connectedMultiple", { count: activeSlots.length, slot: status.slot })
                      : status.bridgePort
                        ? t("kitty.connectedBridge", { slot: status.slot, port: status.bridgePort })
                        : t("kitty.connectedSlot", { slot: status.slot })
                : queued
                  ? t("kitty.queuedStatus", {
                        slot: status.queuedSlot,
                        position: status.queuePosition || 1
                    })
                  : gatewayRunning
                    ? pairingCode
                        ? t("kitty.gatewayCode", { code: pairingCode })
                        : t("kitty.gatewayReady")
                    : t("kitty.stopped");
            if (statusDot)
                statusDot.className = `kittylink-dot${connected ? " ok" : gatewayRunning || queued ? " busy" : ""}`;
            if (statusText) statusText.textContent = text;
            if (summary) summary.textContent = text;

            if (errorBox) {
                const error = lastError || status.error || status.bridgeError || "";
                errorBox.hidden = !error;
                errorBox.textContent = error || "";
            }

            if (slotsTitle) {
                slotsTitle.textContent =
                    connected || queued
                        ? status.connectionMode === "local"
                            ? t("kitty.slotsLocalTitle")
                            : t("kitty.slotsRemoteTitle")
                        : gatewayRunning
                          ? t("kitty.slotsLocalTitle")
                          : t("kitty.slotsIdleTitle");
            }

            const addresses = Array.isArray(status.gatewayAddresses) ? status.gatewayAddresses : [];
            if (gatewayAddress) {
                gatewayAddress.textContent =
                    gatewayRunning && addresses.length
                        ? t("kitty.gatewayAddress", { addresses: addresses.join(" / ") })
                        : t("kitty.gatewayAddressStopped");
            }
            if (copyAddress) {
                copyAddress.hidden = !(gatewayRunning && addresses.length);
                copyAddress.onclick = () => {
                    if (!addresses.length) return;
                    api?.postMessage({ type: "kittyLinkCopyAddress", address: addresses[0] });
                    copyAddress.textContent = t("kitty.copied");
                    setTimeout(() => {
                        copyAddress.textContent = t("kitty.copyAddress");
                    }, 1200);
                };
            }
            if (pairCode && document.activeElement !== pairCode) pairCode.value = status.fixedPairingCode || "";
            if (start) start.disabled = gatewayRunning;
            if (stop) stop.disabled = !gatewayRunning;
            if (disconnect) disconnect.disabled = !connected && !queued;
            if (connectAll) connectAll.disabled = status.connectingAll === true || !connected;
            if (buildAndFlashAll) {
                const boundOnlineCount = (Array.isArray(status.slots) ? status.slots : []).filter(
                    (slot) => slot.online && slot.binding
                ).length;
                buildAndFlashAll.hidden = boundOnlineCount === 0;
                buildAndFlashAll.disabled = buildingSlot !== null || boundOnlineCount === 0;
            }
            if (connectGateway) connectGateway.disabled = connected || queued;
            if (loginGateway) loginGateway.disabled = connected || queued;
            if (remoteDetails) {
                remoteDetails.open = !gatewayRunning || ((connected || queued) && status.connectionMode === "remote");
            }

            const uart = status.uart || {};
            const pair = uart.virtualComPair || null;
            const externalComPort = connected && pair && uart.serialOpen ? pair.clientPort : "";
            const params = t("kitty.uartParams", {
                baud: uart.baud || 115200,
                dataBits: uart.dataBits || 8,
                parity: uart.parity || "none",
                stopBits: uart.stopBits || 1
            });
            let uartSummary = t("kitty.uartOffline");
            if (connected) {
                if (uart.state === "waiting") uartSummary = `${t("kitty.uartWaiting")} · ${params}`;
                else if (uart.lastError) uartSummary = uart.lastError;
                else uartSummary = `${t("kitty.uartReady")} · ${params}`;
            }
            if (uartText) uartText.textContent = uartSummary;
            if (uartEndpoint) {
                if (connected && pair && uart.serialOpen) {
                    uartEndpoint.textContent = t("kitty.uartVirtualCom", {
                        port: pair.clientPort,
                        bridge: pair.bridgePort
                    });
                } else if (connected && uart.tcpEndpoint) {
                    uartEndpoint.textContent = t("kitty.uartMcpOnly", { endpoint: uart.tcpEndpoint });
                } else {
                    uartEndpoint.textContent = connected ? t("kitty.uartMcpOnly", { endpoint: "—" }) : "";
                }
            }
            if (copyCom) {
                copyCom.disabled = !externalComPort;
                copyCom.onclick = () => {
                    if (!externalComPort) return;
                    api?.postMessage({ type: "kittyLinkCopyText", text: externalComPort });
                    copyCom.textContent = t("kitty.copied");
                    setTimeout(() => {
                        copyCom.textContent = t("kitty.copyCom");
                    }, 1200);
                };
            }
            renderSlots(status);
            if (typeof onActiveSlotChange === "function") {
                const activeList = Array.isArray(status.activeSlots) ? status.activeSlots : [];
                const activeNum = Number.isInteger(status.slot)
                    ? status.slot
                    : activeList.length
                      ? Number(activeList[0].slot)
                      : null;
                const slotObj =
                    Number.isInteger(activeNum) && Array.isArray(status.slots)
                        ? status.slots.find((item) => Number(item.slot) === activeNum) || null
                        : null;
                const activeEntry =
                    Number.isInteger(activeNum)
                        ? activeList.find((item) => Number(item.slot) === activeNum) || null
                        : null;
                onActiveSlotChange({
                    slot: activeNum,
                    alias: slotObj?.alias || activeEntry?.alias || "",
                    binding: slotObj?.binding || activeEntry?.binding || status.activeBinding || null,
                    connected: Boolean(status.connected)
                });
            }
        }

        if (refresh)
            refresh.onclick = (event) => {
                event.preventDefault();
                api?.postMessage({ type: "refreshKittyLinkStatus" });
            };
        if (connectGateway) connectGateway.onclick = () => api?.postMessage({ type: "kittyLinkConnectRemote" });
        if (connectAll) connectAll.onclick = () => api?.postMessage({ type: "kittyLinkConnectAll" });
        if (buildAndFlashAll)
            buildAndFlashAll.onclick = () => {
                buildingSlot = -1;
                lastError = "";
                render(last);
                api?.postMessage({ type: "kittyLinkBuildAndFlashAll" });
            };
        if (loginGateway) loginGateway.onclick = () => api?.postMessage({ type: "kittyLinkLoginGateway" });
        if (setPairCode)
            setPairCode.onclick = () =>
                api?.postMessage({ type: "kittyLinkSetPairingCode", code: pairCode?.value?.trim() || "" });
        if (pairCode)
            pairCode.onkeydown = (event) => {
                if (event.key === "Enter") {
                    event.preventDefault();
                    setPairCode?.click();
                }
            };
        if (revokeTrusted) revokeTrusted.onclick = () => api?.postMessage({ type: "kittyLinkRevokeTrustedClients" });

        return {
            render: () => render(),
            onStatus(message) {
                buildingSlot = null;
                if (message?.connected || message?.queued) lastError = "";
                render(message || {});
            },
            onError(message) {
                pendingSlot = null;
                buildingSlot = null;
                lastError = String(message || "");
                render(last || {});
            },
            routes: {
                kittyLinkStatus: (message) => {
                    buildingSlot = null;
                    if (message?.connected || message?.queued) lastError = "";
                    render(message || {});
                },
                kittyLinkError: (message) => {
                    pendingSlot = null;
                    buildingSlot = null;
                    lastError = String(message?.message || "");
                    render(last || {});
                }
            }
        };
    }
    return { create };
});
