"use strict";
(function (root) {
    const PROBE_CARD_ICONS = {
        usb: '<path d="M12 3v13"/><circle cx="12" cy="19" r="2.5"/><path d="m9 6 3-3 3 3M12 13l-5-3V8M12 11l5-3V6"/><rect x="5.5" y="6" width="3" height="2"/><circle cx="17" cy="5" r="1.2"/>',
        info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
        current: '<path d="m5 12.5 4.5 4.5L19 7.5"/>'
    };
    // Every entry of the list is the same card: a device the user can pick, the saved device that is not connected,
    // or a line explaining why the list cannot pick one. Only a device card holds a button.
    function probeCard({
        deviceId,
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
        main.insertAdjacentHTML(
            "afterbegin",
            '<svg viewBox="0 0 24 24" aria-hidden="true">' + PROBE_CARD_ICONS[info ? "info" : "usb"] + "</svg>"
        );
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
    root.EmberProbeProbeCard = { create: probeCard, appendAliasButton };
})(globalThis);
