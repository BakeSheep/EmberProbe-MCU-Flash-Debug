"use strict";
(function (root) {
    const PROBE_FAMILY_LABELS = {
        jlink: "J-Link",
        "cmsis-dap": "CMSIS-DAP",
        stlink: "ST-Link",
        xds110: "XDS110",
        nulink: "Nu-Link"
    };
    const PROBE_CARD_ICONS = {
        usb: '<path d="M12 3v13"/><circle cx="12" cy="19" r="2.5"/><path d="m9 6 3-3 3 3M12 13l-5-3V8M12 11l5-3V6"/><rect x="5.5" y="6" width="3" height="2"/><circle cx="17" cy="5" r="1.2"/>',
        wireless:
            '<circle cx="12" cy="12" r="2"/><path d="M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.5 5.5a9.2 9.2 0 0 0 0 13M18.5 5.5a9.2 9.2 0 0 1 0 13"/>',
        wifi: '<path d="M4.5 9.5a11 11 0 0 1 15 0M7.8 13a6.5 6.5 0 0 1 8.4 0"/><circle cx="12" cy="17.5" r="1.5"/>',
        serial: '<rect x="4" y="6" width="16" height="12" rx="2"/><circle cx="8.5" cy="10.5" r="1"/><circle cx="12" cy="10.5" r="1"/><circle cx="15.5" cy="10.5" r="1"/><circle cx="10.2" cy="14" r="1"/><circle cx="13.8" cy="14" r="1"/>',
        info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
        current: '<path d="m5 12.5 4.5 4.5L19 7.5"/>'
    };
    // Every entry of the list is the same card: a device the user can pick, the saved device that is not connected,
    // or a line explaining why the list cannot pick one. Only a device card holds a button.
    function probeCard({
        deviceId,
        icon,
        title,
        alias,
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
        if (alias) {
            const heading = document.createElement("span");
            heading.className = "probe-card-heading";
            const label = document.createElement("strong");
            label.textContent = alias;
            heading.append(label, name);
            copy.append(heading);
        } else {
            copy.append(name);
        }
        if (detail) {
            const small = document.createElement("small");
            small.textContent = detail;
            copy.append(small);
        }
        main.append(copy);
        card.append(main);
        // The device in use is marked by a check; its button is pressed and its tooltip says why it is used.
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
    function appendAliasButton(card, device, t) {
        const hasCardActions = Array.isArray(device?.cardActions) && device.cardActions.length > 0;
        if (!device.canEditAlias && (device.contributed || hasCardActions)) return;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "probe-more-button probe-alias-edit";
        button.textContent = t("probe.aliasLabel");
        button.title = t(device.canEditAlias ? "probe.editAlias" : "probe.aliasUnavailable");
        button.setAttribute("aria-label", button.title);
        button.disabled = !device.canEditAlias;
        button.dataset.deviceId = device.id;
        card.append(button);
    }
    function appendCardActions(card, device, t, busy = false) {
        if (!Array.isArray(device?.cardActions) || !device.cardActions.length) return;
        for (const action of device.cardActions) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "probe-more-button probe-card-action";
            button.textContent = action.labelKey ? t(action.labelKey) : action.label || action.id;
            const title = action.titleKey ? t(action.titleKey) : action.title || button.textContent;
            button.title = title;
            button.setAttribute("aria-label", title);
            button.dataset.backendId = device.backendId || "";
            button.dataset.actionId = action.id;
            button.dataset.deviceId = device.id || "";
            button.dataset.disabledWhenBusy = action.disabledWhenBusy === false ? "0" : "1";
            button.dataset.disabled = action.disabled ? "1" : "0";
            button.disabled = Boolean(action.disabled || (busy && action.disabledWhenBusy !== false));
            card.append(button);
        }
    }
    function syncCardActions(container, busy) {
        container?.querySelectorAll("button.probe-card-action").forEach((button) => {
            button.disabled =
                button.dataset.disabled === "1" || (button.dataset.disabledWhenBusy !== "0" && Boolean(busy));
        });
    }
    function cardActionMessage(target) {
        const button = target?.closest?.("button.probe-card-action");
        if (!button || button.disabled) return null;
        const backendId = button.dataset.backendId || "";
        const deviceId = button.dataset.deviceId || "";
        const actionId = button.dataset.actionId || "";
        if (!backendId || !deviceId || !actionId) return null;
        return { type: "probeCardAction", backendId, deviceId, actionId };
    }
    // The driver a J-Link's control shows, or "" when the helper cannot switch it.
    function switchableDriver(device) {
        const kind = device?.driver?.kind;
        return kind === "repair" ? "segger" : kind === "ready" ? "winusb" : "";
    }
    function buildDeviceCard(device, m, source, t, busy) {
        const alias = device.alias ? t("probe.aliasValue", { alias: device.alias }) : "";
        const switchesScript = m.state !== "unconfigured" && !device.matchesDebugger && device.defaultConfig;
        const card = probeCard({
            deviceId: device.id,
            icon: device.icon,
            title: device.title || PROBE_FAMILY_LABELS[device.family] || device.family || "USB",
            alias: device.alias,
            detail:
                device.detail ||
                [
                    device.trustedSerial || device.serial || t("probe.noSerialShort"),
                    device.targetCore || "",
                    !device.selectable && device.reasonKey ? t(device.reasonKey) : ""
                ]
                    .filter(Boolean)
                    .join(" · "),
            tooltip:
                device.tooltip ||
                [
                    device.name,
                    alias,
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
        appendAliasButton(card, device, t);
        appendCardActions(card, device, t, busy);
        return card;
    }
    function buildTargetMismatchCard(targetMismatch, t, busy) {
        const card = probeCard({
            title: t("probe.targetChanged"),
            detail: t("probe.targetChangedDetail", targetMismatch),
            tooltip: t("probe.targetChangedHint"),
            info: true,
            warn: true
        });
        const accept = document.createElement("button");
        accept.type = "button";
        accept.className = "probe-more-button probe-target-accept";
        accept.textContent = t("probe.useCurrentTarget");
        accept.disabled = Boolean(busy);
        card.append(accept);
        return card;
    }
    root.EmberProbeProbeCard = {
        PROBE_FAMILY_LABELS,
        create: probeCard,
        switchableDriver,
        buildDeviceCard,
        buildTargetMismatchCard,
        appendAliasButton,
        appendCardActions,
        syncCardActions,
        cardActionMessage
    };
})(globalThis);
