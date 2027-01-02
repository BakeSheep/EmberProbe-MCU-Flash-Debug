(function () {
    "use strict";

    var cfg = window.__EMBERPROBE_CLION__ || {};
    var persisted = cfg.state && typeof cfg.state === "object" ? cfg.state : {};
    // Only replay initialization and the most recent UI state. A command issued
    // without a connection must never execute later against a different target.
    var outgoingQueue = new Map();
    var offlineDialog = null;
    var pendingDomMessages = [];
    var ws = null;
    var closed = false;
    var reconnectTimer = null;
    var themeRev = 0;
    var currentThemeKind = cfg.themeKind === "light" ? "light" : "dark";
    // JetBrains JCEF OSR maps bidirectional CSS resize cursors (ew-resize, ns-resize, etc.) and grab/grabbing
    // to DEFAULT_CURSOR in libjcef.so. Translate them to single-direction AWT resize/move cursors that JCEF maps.
    var JCEF_CURSOR_MAP = {
        "ew-resize": "e-resize",
        "col-resize": "e-resize",
        "ns-resize": "n-resize",
        "row-resize": "n-resize",
        "nesw-resize": "ne-resize",
        "nwse-resize": "nw-resize",
        grab: "move",
        grabbing: "move",
        "zoom-in": "crosshair",
        "zoom-out": "crosshair"
    };

    function mapJcefCursor(value) {
        if (typeof value !== "string") return value;
        var key = value.trim().toLowerCase();
        return Object.prototype.hasOwnProperty.call(JCEF_CURSOR_MAP, key) ? JCEF_CURSOR_MAP[key] : value;
    }

    function rewriteStyleRules(rules) {
        if (!rules) return;
        for (var i = 0; i < rules.length; i++) {
            var rule = rules[i];
            if (rule && rule.style && typeof rule.style.getPropertyValue === "function") {
                var cur = rule.style.getPropertyValue("cursor");
                if (cur) {
                    var mapped = mapJcefCursor(cur);
                    if (mapped !== cur) {
                        rule.style.setProperty("cursor", mapped, rule.style.getPropertyPriority("cursor"));
                    }
                }
            }
            if (rule && rule.cssRules) rewriteStyleRules(rule.cssRules);
        }
    }

    function rewriteDocumentStyleSheets() {
        var sheets = document && document.styleSheets;
        if (!sheets) return;
        for (var i = 0; i < sheets.length; i++) {
            try {
                rewriteStyleRules(sheets[i].cssRules);
            } catch (error) {
                /* Skip inaccessible stylesheets. */
            }
        }
    }

    function installJcefCursorShim() {
        if (typeof CSSStyleDeclaration === "undefined" || !CSSStyleDeclaration.prototype) return;
        var proto = CSSStyleDeclaration.prototype;
        if (typeof proto.setProperty === "function") {
            var origSetProperty = proto.setProperty;
            proto.setProperty = function setProperty(name, value, priority) {
                if (typeof name === "string" && name.toLowerCase() === "cursor") {
                    return origSetProperty.call(this, name, mapJcefCursor(value), priority);
                }
                return origSetProperty.call(this, name, value, priority);
            };
        }
        var desc = Object.getOwnPropertyDescriptor(proto, "cursor");
        if (desc && typeof desc.set === "function" && desc.configurable !== false) {
            Object.defineProperty(proto, "cursor", {
                configurable: true,
                enumerable: desc.enumerable,
                get: desc.get,
                set: function setCursor(value) {
                    desc.set.call(this, mapJcefCursor(value));
                }
            });
        }
    }

    function applyThemeClass(kind) {
        currentThemeKind = kind === "light" ? "light" : "dark";
        var themeClass = currentThemeKind === "light" ? "vscode-light" : "vscode-dark";
        themeRev += 1;
        var rev = String(themeRev);
        if (document.body) {
            if (document.body.classList) {
                document.body.classList.toggle("vscode-light", currentThemeKind === "light");
                document.body.classList.toggle("vscode-dark", currentThemeKind !== "light");
            }
            if (typeof document.body.setAttribute === "function") {
                document.body.setAttribute("data-vscode-theme-kind", themeClass);
            }
            if (document.body.style && document.body.style.setProperty) {
                document.body.style.setProperty("--ep-clion-theme-rev", rev);
            }
        }
        if (document.documentElement && document.documentElement.style && document.documentElement.style.setProperty) {
            document.documentElement.style.setProperty("--ep-clion-theme-rev", rev);
        }
    }

    installJcefCursorShim();

    function dispatchOrQueueMessage(data) {
        if (document.readyState === "loading") {
            pendingDomMessages.push(data);
        } else {
            window.dispatchEvent(new MessageEvent("message", { data: data }));
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener(
            "DOMContentLoaded",
            function () {
                applyThemeClass(currentThemeKind);
                rewriteDocumentStyleSheets();
                var queued = pendingDomMessages.splice(0);
                for (var i = 0; i < queued.length; i++) {
                    window.dispatchEvent(new MessageEvent("message", { data: queued[i] }));
                }
            },
            { once: true }
        );
    } else {
        applyThemeClass(currentThemeKind);
        rewriteDocumentStyleSheets();
    }
    if (typeof window.addEventListener === "function") {
        window.addEventListener("load", rewriteDocumentStyleSheets, { once: true });
    }

    function updateThemeCss(css, kind) {
        var el = document.getElementById("clion-theme-vars");
        if (!el) {
            el = document.createElement("style");
            el.id = "clion-theme-vars";
            if (cfg.nonce) el.setAttribute("nonce", cfg.nonce);
            (document.head || document.documentElement).appendChild(el);
        }
        el.textContent = String(css || "");
        if (kind === "light" || kind === "dark") applyThemeClass(kind);
        else applyThemeClass(currentThemeKind);
    }

    function sendRaw(envelope) {
        // Webview -> host uses JSON. Preserve FFT buffers as dense arrays, not objects with numeric keys.
        var payload =
            envelope.data?.type === "exportCsv" && envelope.data.spectrum
                ? JSON.stringify(envelope, (_, value) => (ArrayBuffer.isView(value) ? Array.from(value) : value))
                : JSON.stringify(envelope);
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(payload);
        } else if (!closed) {
            if (envelope.kind === "state") outgoingQueue.set("state", payload);
            else if (
                envelope.data?.type === "ready" ||
                envelope.data?.type === "initCheck" ||
                envelope.data?.type === "getWebviewSettings" ||
                envelope.data?.type === "getAgentPermissions" ||
                envelope.data?.type === "getMcpClients" ||
                (envelope.data?.type === "samplingArchiveInfo" && envelope.data.openExport !== true)
            ) {
                outgoingQueue.set(envelope.data.type, payload);
            }
        }
    }

    function flushQueue() {
        for (var [key, payload] of outgoingQueue) {
            if (!ws || ws.readyState !== WebSocket.OPEN) break;
            ws.send(payload);
            outgoingQueue.delete(key);
        }
    }

    function showOffline() {
        if (closed || offlineDialog || ws?.readyState === WebSocket.OPEN) return;
        if (!document.body) {
            document.addEventListener("DOMContentLoaded", showOffline, { once: true });
            return;
        }
        offlineDialog = document.createElement("dialog");
        offlineDialog.setAttribute("role", "alertdialog");
        var chinese = document.documentElement.lang?.startsWith("zh");
        var title = chinese ? "正在重新连接 EmberProbe…" : "Reconnecting to EmberProbe…";
        offlineDialog.className = "emberprobe-clion-offline";
        offlineDialog.setAttribute("aria-label", title);
        offlineDialog.textContent = title;
        offlineDialog.addEventListener("cancel", function (event) {
            event.preventDefault();
        });
        document.body.appendChild(offlineDialog);
        offlineDialog.showModal();
    }

    var BINARY_CTORS = {
        DataView: DataView,
        Int8Array: Int8Array,
        Uint8Array: Uint8Array,
        Uint8ClampedArray: Uint8ClampedArray,
        Int16Array: Int16Array,
        Uint16Array: Uint16Array,
        Int32Array: Int32Array,
        Uint32Array: Uint32Array,
        Float32Array: Float32Array,
        Float64Array: Float64Array,
        BigInt64Array: typeof BigInt64Array === "function" ? BigInt64Array : null,
        BigUint64Array: typeof BigUint64Array === "function" ? BigUint64Array : null
    };

    function assignBinaryPath(root, path, value) {
        if (!root || typeof root !== "object" || !Array.isArray(path) || !path.length) return;
        var target = root;
        for (var i = 0; i < path.length - 1; i++) {
            var seg = path[i];
            if (seg === "__proto__" || seg === "constructor" || seg === "prototype") return;
            if (!target || typeof target !== "object" || !Object.prototype.hasOwnProperty.call(target, seg)) return;
            target = target[seg];
        }
        var last = path[path.length - 1];
        if (last === "__proto__" || last === "constructor" || last === "prototype") return;
        if (target && typeof target === "object" && Object.prototype.hasOwnProperty.call(target, last)) {
            target[last] = value;
        }
    }

    function decodeBinaryEnvelope(buffer) {
        if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 4) return null;
        var view = new DataView(buffer);
        var headerLen = view.getUint32(0, false);
        var dataStart = 4 + headerLen;
        if (dataStart > buffer.byteLength) return null;
        var headerText = new TextDecoder("utf-8").decode(new Uint8Array(buffer, 4, headerLen));
        var envelope = JSON.parse(headerText);
        if (!envelope || typeof envelope !== "object") return null;
        var bins = envelope.__epBins;
        delete envelope.__epBins;
        if (Array.isArray(bins)) {
            for (var i = 0; i < bins.length; i++) {
                var entry = bins[i];
                if (!entry || typeof entry !== "object") continue;
                if (
                    !Number.isInteger(entry.offset) ||
                    !Number.isInteger(entry.byteLength) ||
                    entry.offset < 0 ||
                    entry.byteLength < 0
                ) {
                    continue;
                }
                var start = dataStart + entry.offset;
                var end = start + entry.byteLength;
                if (end > buffer.byteLength) continue;
                if (entry.type === "ArrayBuffer") {
                    assignBinaryPath(envelope, entry.path, buffer.slice(start, end));
                } else if (Object.prototype.hasOwnProperty.call(BINARY_CTORS, entry.type)) {
                    var Ctor = BINARY_CTORS[entry.type];
                    if (!Ctor) continue;
                    var bpe = Ctor.BYTES_PER_ELEMENT || 1;
                    if (entry.byteLength % bpe !== 0) continue;
                    if (entry.type === "DataView") {
                        assignBinaryPath(envelope, entry.path, new DataView(buffer, start, entry.byteLength));
                    } else if (start % bpe === 0) {
                        assignBinaryPath(envelope, entry.path, new Ctor(buffer, start, entry.byteLength / bpe));
                    } else {
                        assignBinaryPath(envelope, entry.path, new Ctor(buffer.slice(start, end)));
                    }
                }
            }
        }
        return envelope;
    }

    function connect() {
        if (closed || !cfg.wsUrl) return;
        try {
            ws = new WebSocket(cfg.wsUrl);
            ws.binaryType = "arraybuffer";
        } catch (error) {
            scheduleReconnect();
            return;
        }
        ws.addEventListener("open", function () {
            if (offlineDialog) {
                offlineDialog.close();
                offlineDialog.remove();
                offlineDialog = null;
            }
            flushQueue();
        });
        ws.addEventListener("message", function (event) {
            var envelope;
            try {
                envelope =
                    event.data instanceof ArrayBuffer ? decodeBinaryEnvelope(event.data) : JSON.parse(event.data);
            } catch (error) {
                return;
            }
            if (!envelope || typeof envelope !== "object") return;
            if (envelope.kind === "theme") {
                updateThemeCss(envelope.css, envelope.themeKind);
                return;
            }
            if (envelope.kind === "reload") {
                window.location.reload();
                return;
            }
            if (envelope.kind === "message") {
                dispatchOrQueueMessage(envelope.data);
            }
        });
        ws.addEventListener("close", function () {
            if (!closed) scheduleReconnect();
        });
        ws.addEventListener("error", function () {
            try {
                ws.close();
            } catch (error) {
                /* ignore */
            }
        });
    }

    function scheduleReconnect() {
        if (reconnectTimer || closed) return;
        showOffline();
        reconnectTimer = setTimeout(function () {
            reconnectTimer = null;
            connect();
        }, 500);
    }

    window.addEventListener("beforeunload", function () {
        closed = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (ws) {
            try {
                ws.close();
            } catch (error) {
                /* ignore */
            }
        }
    });

    window.acquireVsCodeApi = function acquireVsCodeApi() {
        return {
            postMessage: function postMessage(message) {
                sendRaw({ kind: "message", data: message });
            },
            getState: function getState() {
                return persisted;
            },
            setState: function setState(next) {
                persisted = next && typeof next === "object" ? next : {};
                sendRaw({ kind: "state", data: persisted });
                return persisted;
            }
        };
    };

    connect();
})();
