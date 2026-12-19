"use strict";

const { classifyRssiLevel } = require("../../nearDapProtocol");
const { boardMac } = require("./deviceRegistry");

function signal(value, t) {
    return Number.isFinite(value) && value < 0
        ? t("neardap.cardTooltipRssiDbm", { level: t(`neardap.rssi.${classifyRssiLevel(value)}`), rssi: value })
        : "";
}

function sleCompactStatus(board, peerWifi, t) {
    const state = String(board.linkState || "").toUpperCase();
    const peer = boardMac(board.peerMac);
    if (state === "READY" && peer) return t("neardap.link.ready");
    if (peerWifi) return t("neardap.peerWifi");
    if (state === "CONNECTING" || state === "CONN") return t("neardap.link.connecting");
    return t("neardap.link.searching");
}

function wifiCompactStatus(board, wifi, t) {
    if (wifi) {
        return [wifi.address, wifi.busy ? t("neardap.wifiBusyTag") : ""].filter(Boolean).join(" · ");
    }
    if (board?.wifiState === "JOINING") return t("neardap.link.connecting");
    if (board?.wifiState === "DHCP") return t("neardap.wifiDhcpShort");
    if (board?.wifiState === "RETRY") return t("neardap.wifiRetrying");
    return t("neardap.unconfirmed");
}

function buildPassiveCards({ s, activeBackendId, routes, t }) {
    const active = activeBackendId === "near-dap";
    const configure = (payload) => ({
        id: "configure",
        labelKey: "neardap.quickConfig",
        titleKey: "neardap.quickConfigTitle",
        payload
    });
    const cards = [];

    for (const route of routes) {
        const { id, mac, board, wifi, mode, peerWifi, blocked, selected, changed, autoCount } = route;
        const isWifi = mode === "wifi";
        const isIdle = mode === "idle";
        const port = board?.port || "";
        const endpoint = wifi?.endpoint || "";
        const status = isWifi
            ? wifiCompactStatus(board, wifi, t)
            : mode === "sle"
              ? sleCompactStatus(board, peerWifi, t)
              : "";
        const warning =
            changed && !(isWifi && !wifi)
                ? t("neardap.changed")
                : autoCount
                  ? t(autoCount > 1 ? "neardap.chooseBoard" : "neardap.portAutoShort")
                  : "";
        const identity = mac || (!isWifi ? port : "");
        const detail = [t("neardap.modeShort." + mode), warning, status, identity].filter(Boolean).join(" · ");
        const pin = boardMac(board?.pinnedMac);
        const peer = mode === "sle" ? boardMac(board?.peerMac) : "";
        const bindingLine = mode === "sle" ? t(pin ? "neardap.paired" : "neardap.unbound") : "";
        const rssiLine = isWifi
            ? signal(wifi?.rssi ?? board?.wifiRssi, t)
            : mode === "sle"
              ? signal(board?.sleRssi, t)
              : "";
        const wifiSsidLine = isWifi && board?.wifiSsid ? `Wi-Fi: ${board.wifiSsid}` : "";
        const tooltip = [
            detail,
            bindingLine,
            wifiSsidLine,
            rssiLine,
            port ? t("neardap.cardTooltipPort", { port }) : "",
            mac ? t("neardap.cardTooltipMac", { mac }) : "",
            endpoint ? t("neardap.cardTooltipWifi", { endpoint }) : "",
            pin ? t("neardap.cardTooltipPinned", { mac: pin }) : "",
            peer ? t("neardap.cardTooltipPeer", { mac: peer }) : "",
            board?.fwVersion || wifi?.fwVersion
                ? t("neardap.cardTooltipFirmware", { version: board?.fwVersion || wifi?.fwVersion })
                : "",
            t("neardap.cardTooltipHint")
        ]
            .filter(Boolean)
            .join("\n");
        cards.push({
            id,
            backendId: "near-dap",
            family: "near-dap",
            title: "Near-DAP",
            serial: mac || port || endpoint,
            ...(mac ? { trustedSerial: mac } : {}),
            icon: isWifi ? "wifi" : mode === "sle" ? "wireless" : "usb",
            detail,
            tooltip,
            selected: active && selected,
            selectable: !blocked,
            ...(isIdle ? { reasonKey: "neardap.idleReason" } : {}),
            cardActions: [
                configure({ deviceId: id, port, endpoint, mac, mode, transportKind: isWifi ? "tcp" : "serial" })
            ]
        });
    }

    if (active && !cards.length) {
        cards.push({
            id: "neardap:setup",
            backendId: "near-dap",
            icon: "wireless",
            title: "Near-DAP",
            detail: t(s.wifi ? "backend.nearDapWifiHostRequired" : "backend.nearDapPortRequired"),
            tooltip: t("neardap.quickConfigTitle"),
            selected: false,
            selectable: false,
            cardActions: [configure({})]
        });
    }
    return cards;
}

module.exports = { buildPassiveCards };
