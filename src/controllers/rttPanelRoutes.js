"use strict";
const { MAX_INPUT_BYTES, MAX_WRITE_BYTES } = require("../services/rttTerminalService");
const { openExternalLink, openSourceLink } = require("../services/rttLinkResolver");
const { webviewSettings } = require("../services/webviewSettings");
const { routeFor } = require("./webviewRoutes");

// Message routes of the bottom panel's RTT terminal. A route takes the page ({ host, panel, post, vscode }, where host
// is the MainViewProvider and panel its RttPanelHost) and the message.

const validChannel = (channel) => Number.isSafeInteger(channel) && channel >= 0;

const RTT_PANEL_ROUTES = {
    // The page loaded or reloaded: it gets everything the channels hold, then output as it comes.
    ready: ({ host, panel, post }) => {
        post(host._rttTerminals.panelSnapshot());
        panel.pageReady();
    },
    getWebviewSettings: ({ post, vscode }) => post(webviewSettings(vscode)),
    copyText: ({ host }, message) => {
        if (typeof message.text === "string" && typeof host._copyToClipboard === "function")
            return host._copyToClipboard(message.text);
    },
    // A line typed into the input box; the page hears how it ended.
    rttSend: async ({ host, post }, message) => {
        const { id, channel, text } = message;
        const valid =
            validChannel(channel) &&
            typeof text === "string" &&
            !/[\x00-\x1f\x7f-\x9f]/.test(text) &&
            Buffer.byteLength(text, "utf8") <= MAX_INPUT_BYTES;
        const result = valid
            ? await host._rttTerminals.sendInput(channel, text, { resume: message.resume === true })
            : { ok: false, message: host._t("rtt.input.invalid") };
        post({ type: "rttSendResult", id, message: result.message, ...result });
    },
    // A keystroke in raw mode; only a refusal is reported back.
    rttSendRaw: async ({ host, post }, message) => {
        const { channel, generation, data } = message;
        const valid =
            validChannel(channel) &&
            Number.isSafeInteger(generation) &&
            generation >= 0 &&
            typeof data === "string" &&
            data.length > 0 &&
            Buffer.byteLength(data, "utf8") <= MAX_WRITE_BYTES;
        const result = valid
            ? await host._rttTerminals.sendRaw(channel, data, generation)
            : { ok: false, message: host._t("rtt.input.invalid") };
        if (!result.ok) post({ type: "rttInputProblem", channel, generation, message: result.message });
    },
    rttClear: ({ host }, message) => {
        if (validChannel(message.channel)) host._rttTerminals.clearChannel(message.channel);
    },
    rttOpenExternal: ({ vscode }, message) => openExternalLink(vscode, message.url),
    rttOpenSourceLink: ({ host, vscode }, message) =>
        openSourceLink(vscode, message, { t: (key, params) => host._t(key, params) })
};

// The message handler of the panel's view. Messages of unknown types are ignored.
function createRttPanelHandler(host, panel, vscode) {
    const page = {
        host,
        panel,
        vscode,
        // Replies go straight to the page, even before it reported ready.
        post: (message) => Promise.resolve(panel._view?.webview.postMessage(message)).catch(() => {})
    };
    return async (message) => {
        const route = routeFor(RTT_PANEL_ROUTES, message);
        if (route) await route(page, message);
    };
}

module.exports = { RTT_PANEL_ROUTES, createRttPanelHandler };
