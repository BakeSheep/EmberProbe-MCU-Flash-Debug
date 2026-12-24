(function () {
    "use strict";

    var cfg = window.__EMBERPROBE_CLION__ || {};
    var persisted = cfg.state && typeof cfg.state === "object" ? cfg.state : {};
    var outgoingQueue = [];
    var ws = null;
    var closed = false;
    var reconnectTimer = null;

    function updateThemeCss(css) {
        var el = document.getElementById("clion-theme-vars");
        if (!el) {
            el = document.createElement("style");
            el.id = "clion-theme-vars";
            if (cfg.nonce) el.setAttribute("nonce", cfg.nonce);
            (document.head || document.documentElement).appendChild(el);
        }
        el.textContent = String(css || "");
    }

    function sendRaw(envelope) {
        var payload = JSON.stringify(envelope);
        if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(payload);
        } else if (!closed) {
            if (outgoingQueue.length > 512) outgoingQueue.shift();
            outgoingQueue.push(payload);
        }
    }

    function flushQueue() {
        while (ws && ws.readyState === WebSocket.OPEN && outgoingQueue.length) {
            ws.send(outgoingQueue.shift());
        }
    }

    function connect() {
        if (closed || !cfg.wsUrl) return;
        try {
            ws = new WebSocket(cfg.wsUrl);
        } catch (error) {
            scheduleReconnect();
            return;
        }
        ws.addEventListener("open", function () {
            flushQueue();
        });
        ws.addEventListener("message", function (event) {
            var envelope;
            try {
                envelope = JSON.parse(event.data);
            } catch (error) {
                return;
            }
            if (!envelope || typeof envelope !== "object") return;
            if (envelope.kind === "theme") {
                updateThemeCss(envelope.css);
                return;
            }
            if (envelope.kind === "reload") {
                window.location.reload();
                return;
            }
            if (envelope.kind === "message") {
                window.dispatchEvent(new MessageEvent("message", { data: envelope.data }));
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
