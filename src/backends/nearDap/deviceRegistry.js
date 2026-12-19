"use strict";

const { parseNearDapWifiHost } = require("../../nearDapProtocol");
const { canonicalPortKey, nearDapDeviceId } = require("../../nearDapDiscovery");

function boardMac(value) {
    return typeof value === "string" && /^[0-9a-f]{12}$/i.test(value) && !/^(000000000000|ffffffffffff)$/i.test(value)
        ? value.toUpperCase()
        : "";
}

function normalizeBoardMode(raw) {
    const upper = String(raw || "")
        .trim()
        .toUpperCase();
    if (upper === "IDLE" || upper === "WIRED" || upper === "SLE" || upper === "WIFI") return upper;
    return "IDLE";
}

function normalizeAttachedBoard(board, mac, attachmentId) {
    const boardMode = normalizeBoardMode(board.boardMode);
    const peerMac = boardMode === "SLE" && board.linkState === "READY" ? boardMac(board.peerMac) : "";
    const wifiEndpoint =
        boardMode === "WIFI" && board.wifiState === "READY"
            ? board.wifiEndpoint || (board.wifiIp ? `${board.wifiIp}:4441` : "")
            : "";
    const pinnedMac = boardMac(board.pinnedMac);
    return {
        normalized: {
            ...board,
            boardMode,
            localMac: mac,
            peerMac,
            pinnedMac,
            peerPinned: Boolean(pinnedMac),
            linkState: boardMode === "SLE" ? String(board.linkState || "SCAN").toUpperCase() : "OFF",
            wifiEndpoint,
            attachmentId
        },
        boardMode,
        wifiEndpoint
    };
}

function buildRouteEntry(d, s, requested, records, macId, auto, usbCount) {
    const { board, wifi, mac } = d;
    const changed = Boolean(
        s.expectedLocalMac && (requested === d ? mac !== s.expectedLocalMac : !requested && mac === s.expectedLocalMac)
    );
    const chosen = d === requested && !changed;
    const mode = board ? normalizeBoardMode(board.boardMode).toLowerCase() : "wifi";
    const pin = boardMac(board?.pinnedMac);
    const peerMac = chosen && s.wireless && s.peer ? boardMac(s.peer) : pin;
    const peer = peerMac && records.get(macId(peerMac));
    const peerWifi = Boolean(
        mode === "sle" && peer && (peer.wifi || peer.board?.boardMode === "WIFI") && board?.linkState !== "READY"
    );
    const blocked = mode === "idle" || (mode === "wifi" && !wifi?.endpoint);
    return {
        ...d,
        mode,
        peerWifi,
        blocked,
        changed,
        requested: d === requested,
        selected: chosen && mode === s.mode && !blocked,
        autoCount: auto && board ? usbCount : 0
    };
}

// Only the probe's own MAC identifies a physical board. Ports and IPs are transport locators,
// never separate probes. Authoritative mode always comes from the firmware (`board.boardMode`).
function createDeviceRegistry() {
    const records = new Map();
    const wifiHints = new Set();
    const cache = { scanGeneration: 0 };
    const macId = (mac) => "neardap:mac:" + mac;

    function prune() {
        for (const [id, d] of records) {
            if (!d.board && !d.wifi) records.delete(id);
        }
    }

    function ensure(mac, fallback) {
        const id = mac ? macId(mac) : fallback;
        if (!records.has(id)) records.set(id, { id, mac, board: null, wifi: null });
        const rec = records.get(id);
        if (mac && !rec.mac) rec.mac = mac;
        return rec;
    }

    function lookup(wifi, address) {
        if (!address) return;
        for (const d of records.values()) {
            if (
                wifi
                    ? d.wifi?.endpoint === address
                    : d.board && canonicalPortKey(d.board.port) === canonicalPortKey(address)
            ) {
                return d;
            }
        }
    }

    function find(wifi, address) {
        prune();
        return lookup(wifi, address);
    }

    /**
     * When Board A leaves SLE mode or disconnects, any other board B whose cached USB status
     * still claims `peerMac === A.mac` is immediately invalidated so UI never shows stale
     * "SLE connected" cards. Returns ports of invalidated USB peer boards.
     */
    function invalidateSlePeersOf(mac) {
        const cleanMac = boardMac(mac);
        if (!cleanMac) return [];
        const invalidatedPorts = [];
        for (const other of records.values()) {
            if (!other.board || other.mac === cleanMac) continue;
            if (boardMac(other.board.peerMac) !== cleanMac) continue;
            other.board = {
                ...other.board,
                peerMac: "",
                sleRssi: null,
                linkState: normalizeBoardMode(other.board.boardMode) === "SLE" ? "SCAN" : other.board.linkState
            };
            if (other.board.port) invalidatedPorts.push(other.board.port);
        }
        return invalidatedPorts;
    }

    function recordWifiTelemetry(probe, { source = "lan" } = {}) {
        if (!probe?.endpoint) return [];
        let parsed;
        try {
            parsed = parseNearDapWifiHost(probe.endpoint);
        } catch {
            return [];
        }
        if (!parsed) return [];
        const mac = boardMac(probe.mac);
        const old = lookup(true, parsed.canonical);
        if (old && old.mac !== mac) old.wifi = null;
        const d = ensure(mac, "neardap:wifi:" + parsed.canonical);
        d.wifi = {
            endpoint: parsed.canonical,
            address: parsed.address,
            rssi: probe.rssi ?? null,
            channel: probe.channel || 0,
            busy: probe.busy === true,
            fwVersion: probe.fwVersion || d.wifi?.fwVersion || d.board?.fwVersion || "",
            source:
                source === "lan"
                    ? "lan"
                    : d.wifi?.endpoint === parsed.canonical && d.wifi?.source === "lan"
                      ? "lan"
                      : "usb"
        };
        wifiHints.add(parsed.canonical);
        // If this board was also known over USB, reflect that it is actively in WIFI mode now.
        if (d.board) {
            d.board = {
                ...d.board,
                boardMode: "WIFI",
                linkState: "OFF",
                peerMac: "",
                sleRssi: null,
                wifiState: "READY",
                wifiIp: parsed.host,
                wifiEndpoint: parsed.canonical,
                wifiRssi: probe.rssi ?? d.board.wifiRssi ?? null
            };
        }
        return mac ? invalidateSlePeersOf(mac) : [];
    }

    function syncSlePeerReady(mac, peerMac, sleRssi) {
        const selfMac = boardMac(mac);
        const otherMac = boardMac(peerMac);
        if (!selfMac || !otherMac || selfMac === otherMac) return;
        const peer = records.get(macId(otherMac));
        if (!peer?.board || normalizeBoardMode(peer.board.boardMode) !== "SLE") return;
        if (peer.board.linkState === "READY" && boardMac(peer.board.peerMac) === selfMac) {
            if (peer.board.sleRssi === null && typeof sleRssi === "number" && sleRssi < 0) {
                peer.board = { ...peer.board, sleRssi };
            }
            return;
        }
        peer.board = {
            ...peer.board,
            linkState: "READY",
            peerMac: selfMac,
            sleRssi: typeof sleRssi === "number" && sleRssi < 0 ? sleRssi : (peer.board.sleRssi ?? null)
        };
    }

    function attachUsb(board) {
        const mac = boardMac(board.localMac);
        const old = lookup(false, board.port);
        if (old && old.mac !== mac) old.board = null;
        const d = ensure(mac, nearDapDeviceId(board.port));
        const attachmentId = board.attachmentId || (old === d && d.board?.attachmentId) || "";
        const { normalized, boardMode, wifiEndpoint } = normalizeAttachedBoard(board, mac, attachmentId);
        d.board = normalized;

        if (boardMode !== "WIFI") {
            d.wifi = null;
        } else if (wifiEndpoint) {
            let parsed = null;
            try {
                parsed = parseNearDapWifiHost(wifiEndpoint);
            } catch {}
            if (parsed) {
                wifiHints.add(parsed.canonical);
                d.wifi = {
                    endpoint: parsed.canonical,
                    address: parsed.address,
                    rssi: board.wifiRssi ?? d.wifi?.rssi ?? null,
                    channel: d.wifi?.channel || 0,
                    busy: d.wifi?.endpoint === parsed.canonical && d.wifi.busy === true,
                    fwVersion: board.fwVersion || d.wifi?.fwVersion || "",
                    source: d.wifi?.endpoint === parsed.canonical && d.wifi?.source === "lan" ? "lan" : "usb"
                };
            }
        } else {
            d.wifi = null;
        }

        if (mac && boardMode === "SLE" && d.board.linkState === "READY" && d.board.peerMac) {
            syncSlePeerReady(mac, d.board.peerMac, d.board.sleRssi);
        } else if (mac && (boardMode !== "SLE" || d.board.linkState !== "READY")) {
            return invalidateSlePeersOf(mac);
        }
        return [];
    }

    // Only an OS attachment change invalidates a known USB identity.
    function reconcileUsb(attachments, previous) {
        if (!Array.isArray(attachments)) return;
        const ports = new Map(attachments.map((a) => [canonicalPortKey(a.port), a.attachmentId]));
        for (const d of records.values()) {
            const b = d.board;
            if (!b || !previous.includes(b)) continue;
            const port = canonicalPortKey(b.port);
            if (!/^(?:COM\d+|\/dev\/tty(?:USB|ACM)\d+)$/i.test(port)) continue;
            const id = ports.get(port);
            if (
                !ports.has(port) ||
                (id && b.attachmentId && !b.attachmentId.startsWith("configured:") && id !== b.attachmentId)
            ) {
                d.board = null;
                if (d.wifi?.source === "usb") d.wifi = null;
            } else if (id) {
                b.attachmentId = id;
            }
        }
        prune();
    }

    function updateSerial(serial) {
        for (const d of records.values()) d.board = null;
        for (const b of serial) if (b?.port) attachUsb(b);
        prune();
    }

    function replaceWifi(list) {
        prune();
        for (const d of records.values()) {
            d.wifi = null;
            const b = d.board;
            if (d.mac && b && b.boardMode === "WIFI" && b.wifiState === "READY" && b.wifiEndpoint) {
                recordWifiTelemetry(
                    {
                        endpoint: b.wifiEndpoint,
                        mac: d.mac,
                        rssi: b.wifiRssi,
                        fwVersion: b.fwVersion
                    },
                    { source: "usb" }
                );
            }
        }
        for (const item of list) recordWifiTelemetry(item);
        prune();
    }

    function observeSession(link, port) {
        if (!link) return;
        prune();
        if (link.wifi || (link.boardMode === "WIFI" && !port)) {
            const mac = boardMac(link.localMac);
            const endpoint =
                link.wifiEndpoint ||
                (link.wifiHost
                    ? `${link.wifiHost.includes(":") ? `[${link.wifiHost}]` : link.wifiHost}:${link.wifiPort || 4441}`
                    : link.wifiIp
                      ? `${link.wifiIp}:4441`
                      : "");
            if (mac && endpoint) {
                recordWifiTelemetry({
                    mac,
                    endpoint,
                    rssi: link.wifiRssi,
                    fwVersion: link.fwVersion
                });
            }
        } else if (port) {
            const d = lookup(false, port);
            const same = d && (!boardMac(link.localMac) || boardMac(link.localMac) === d.mac);
            attachUsb({
                ...(same ? d.board : {}),
                ...link,
                boardMode: link.boardMode || (same ? d.board?.boardMode : link.mode?.toUpperCase() || "SLE"),
                localMac: boardMac(link.localMac) || (same ? d.mac : ""),
                port
            });
        }
    }

    function serialBoards() {
        prune();
        return [...records.values()].map((d) => d.board).filter(Boolean);
    }

    function getWifiHintHosts(configuredWifiHost = "") {
        const hints = new Set(wifiHints);
        for (const d of records.values()) {
            if (d.wifi?.endpoint) hints.add(d.wifi.endpoint);
            if (d.board?.wifiEndpoint) hints.add(d.board.wifiEndpoint);
        }
        if (configuredWifiHost) {
            try {
                const parsed = parseNearDapWifiHost(configuredWifiHost);
                if (parsed) hints.add(parsed.canonical);
            } catch {}
        }
        return [...hints];
    }

    // One authoritative route per physical board for all consumers.
    function resolve(s) {
        prune();
        const usb = serialBoards();
        const auto = !s.wifi && s.port.toLowerCase() === "auto";
        const address = s.wifi ? s.wifiTarget?.canonical : auto ? (usb.length === 1 ? usb[0].port : "") : s.port;
        const requested = lookup(s.wifi, address);
        return [...records.values()].map((d) => buildRouteEntry(d, s, requested, records, macId, auto, usb.length));
    }

    function forgetWifi(mac) {
        cache.scanGeneration++;
        const cleanMac = boardMac(mac);
        const d = cleanMac ? records.get(macId(cleanMac)) : null;
        if (d) {
            if (d.wifi?.endpoint) wifiHints.delete(d.wifi.endpoint);
            d.wifi = null;
            if (d.board) {
                d.board = {
                    ...d.board,
                    boardMode: d.board.boardMode === "WIFI" ? "IDLE" : d.board.boardMode,
                    wifiState: "OFF",
                    wifiIp: "",
                    wifiEndpoint: "",
                    wifiSaved: false,
                    wifiSsid: "",
                    wifiRssi: null
                };
            }
        }
        prune();
    }

    function clearCache() {
        cache.scanGeneration++;
        records.clear();
    }

    return {
        cache,
        find,
        resolve,
        serialBoards,
        getWifiHintHosts,
        observeSession,
        recordBoard(board) {
            cache.scanGeneration++;
            return attachUsb(board);
        },
        recordWifiTelemetry,
        reconcileUsb,
        updateSerial,
        replaceWifi,
        forgetWifi,
        invalidateSlePeersOf,
        clearCache
    };
}

module.exports = { boardMac, normalizeBoardMode, createDeviceRegistry };
