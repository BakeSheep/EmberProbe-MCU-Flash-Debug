"use strict";
// The bottom panel's RTT terminal: one xterm.js terminal per up channel (EmberProbeRttTerminal), channel tabs when
// there are several, an overlaid Ctrl+F search bar (EmberProbeRttSearchBar), and an input box below the output like
// the Debug Console's. In raw input mode the box gives way to xterm's VT keyboard input stream. The host keeps each
// channel's scrollback and sends it as a snapshot whenever this page loads.
EmberProbeRttTerminal.installStyleCspShim(document);

const api = window.acquireVsCodeApi ? window.acquireVsCodeApi() : null;
const I18N = window.__I18N__ || { zh: {}, en: {} };
const LANG = window.__LANG__ === "en" ? "en" : "zh";
function t(key, params) {
    return window.EmberProbeRuntime.translate(I18N, LANG, key, params);
}
const MAX_LINES = 10000;
const IS_MAC = /Mac/i.test(navigator.platform || "");
const LINK_MOD = IS_MAC ? "Cmd" : "Ctrl";
const saved = (api?.getState && api.getState()) || {};

const initialBaseAppearance = EmberProbeRttTerminal.readTheme(document, window);

function scaledAppearance(base, zoomFactor) {
    const factor = Number.isFinite(zoomFactor) ? Math.max(0.5, Math.min(2, zoomFactor)) : 1;
    return {
        ...base,
        fontSize: Math.max(6, Math.min(48, Math.round(base.fontSize * factor)))
    };
}

function appearanceSignature(appearance) {
    return JSON.stringify(appearance);
}

const state = {
    status: "stopped",
    inputMode: "line",
    channels: new Map(), // index -> { index, name, active, hasInput, terminal, unread }
    selected: Number.isSafeInteger(saved.selected) ? saved.selected : null,
    history: {},
    pending: 0, // The id of the line being sent, 0 when none is.
    resume: false,
    pendingChannel: null,
    resumeChannel: null,
    seq: 0,
    histPos: null,
    draft: "",
    webglDisabled: false,
    baseAppearance: initialBaseAppearance,
    appearance: scaledAppearance(initialBaseAppearance, Number(saved.pageZoom))
};

const tabs = document.getElementById("tabs"),
    output = document.getElementById("output"),
    terminalHost = document.getElementById("terminalHost"),
    empty = document.getElementById("empty"),
    inputRow = document.getElementById("inputRow"),
    input = document.getElementById("input"),
    inputError = document.getElementById("inputError"),
    rawHint = document.getElementById("rawHint");

function selectedChannel() {
    return state.channels.get(state.selected) || null;
}

function saveState() {
    const next = { selected: state.selected };
    if (Number.isFinite(state.pageZoom?.factor)) next.pageZoom = state.pageZoom.factor;
    api?.setState?.(next);
}

function usable() {
    const channel = selectedChannel();
    return state.status === "running" && !!channel?.active && !!channel.hasInput;
}

function channelLabel(channel) {
    return "#" + channel.index + (channel.name ? " " + channel.name : "");
}

function copyText(text) {
    if (!text) return;
    if (navigator.clipboard?.writeText) {
        Promise.resolve(navigator.clipboard.writeText(text)).catch(() => {
            api?.postMessage({ type: "copyText", text });
        });
        return;
    }
    api?.postMessage({ type: "copyText", text });
}

function sendRaw(data) {
    if (!api || !data || state.inputMode !== "raw" || !usable()) return;
    showInputError("");
    const generation = selectedChannel().generation;
    if (Number.isSafeInteger(generation) && generation >= 0)
        api.postMessage({ type: "rttSendRaw", channel: state.selected, generation, data });
}

function openExternalLink(url) {
    if (!api || typeof url !== "string" || !url) return;
    api.postMessage({ type: "rttOpenExternal", url });
}

function openSourceLink(match) {
    if (!api || !match?.path) return;
    api.postMessage({
        type: "rttOpenSourceLink",
        path: match.path,
        line: match.line,
        column: match.column
    });
}

function onLinkHover(_event, text) {
    output.title = text ? `${text} (${t("rtt.link.followHint", { mod: LINK_MOD })})` : "";
}

function onLinkLeave() {
    output.title = "";
}

const searchBar = EmberProbeRttSearchBar.create({
    bar: document.getElementById("searchBar"),
    input: document.getElementById("searchInput"),
    count: document.getElementById("searchCount"),
    caseBtn: document.getElementById("searchCase"),
    wordBtn: document.getElementById("searchWord"),
    regexBtn: document.getElementById("searchRegex"),
    prevBtn: document.getElementById("searchPrev"),
    nextBtn: document.getElementById("searchNext"),
    closeBtn: document.getElementById("searchClose"),
    t,
    getChannel: () => selectedChannel()?.terminal || null,
    getDecorations: () => state.appearance.searchDecorations,
    onClose: () => {
        if (state.inputMode === "raw") selectedChannel()?.terminal.focus();
        else if (!input.disabled) input.focus();
    }
});

function openSearch() {
    const channel = selectedChannel();
    if (!channel) return;
    const selection = channel.terminal.getSelection().trim();
    searchBar.open(selection && !/[\r\n]/.test(selection) ? selection : "");
}

function createChannelTerminal(index) {
    return EmberProbeRttTerminal.createChannelTerminal({
        index,
        hostEl: terminalHost,
        doc: document,
        xterm: window.EmberProbeXterm,
        appearance: state.appearance,
        scrollback: MAX_LINES,
        isMac: IS_MAC,
        isRawMode: () => state.inputMode === "raw",
        isWritable: () => {
            const channel = state.channels.get(index);
            return state.status === "running" && !!channel?.active && !!channel.hasInput;
        },
        onData: (data) => {
            if (index === state.selected) sendRaw(data);
        },
        onCopy: copyText,
        onOpenExternal: openExternalLink,
        onOpenSource: openSourceLink,
        onFindShortcut: openSearch,
        onLinkHover,
        onLinkLeave,
        onSearchResults: (results) => searchBar.handleResults(results),
        getWebglDisabled: () => state.webglDisabled,
        setWebglDisabled: (value) => {
            state.webglDisabled = !!value;
        }
    });
}

function renderTabs() {
    const list = [...state.channels.values()];
    tabs.hidden = list.length < 2;
    tabs.replaceChildren(
        ...list.map((channel) => {
            const tab = document.createElement("button");
            tab.type = "button";
            tab.className = "tab";
            tab.setAttribute("role", "tab");
            tab.dataset.channel = String(channel.index);
            const selected = channel.index === state.selected;
            tab.setAttribute("aria-selected", String(selected));
            tab.classList.toggle("selected", selected);
            tab.classList.toggle("stopped", !channel.active);
            tab.classList.toggle("unread", !!channel.unread && !selected);
            // Channel names come from the firmware, so they render as text, never as markup.
            tab.textContent = channelLabel(channel);
            if (!channel.active) tab.title = t("rtt.panel.channelStopped");
            return tab;
        })
    );
}

function renderActiveTerminal(previousChannel = null) {
    const channel = selectedChannel();
    empty.hidden = !!channel;
    terminalHost.hidden = !channel;
    for (const entry of state.channels.values()) {
        if (entry !== channel) entry.terminal.setActive(false);
    }
    if (channel) {
        channel.terminal.setActive(true);
        channel.terminal.syncInputMode();
    }
    if (previousChannel !== channel) {
        onLinkLeave();
        searchBar.onChannelChanged(previousChannel?.terminal || null, channel?.terminal || null);
    }
}

function select(index) {
    if (!state.channels.has(index)) return;
    const previous = selectedChannel();
    state.selected = index;
    state.channels.get(index).unread = false;
    state.histPos = null;
    showInputError("");
    saveState();
    renderTabs();
    renderActiveTerminal(previous);
    renderInput();
}

// Keeps the channel list in line with the host's, creating xterm wrappers for new channels and disposing removed ones.
function syncChannels(list, activate = true) {
    const previous = selectedChannel();
    const next = new Map();
    for (const item of [...(list || [])].sort((a, b) => a.index - b.index)) {
        const channel = state.channels.get(item.index) || {
            index: item.index,
            generation: item.generation,
            terminal: createChannelTerminal(item.index),
            unread: false
        };
        if (channel.generation !== item.generation) {
            channel.terminal.changeAttachment();
            channel.generation = item.generation;
            if (item.index === state.selected) showInputError("");
        }
        channel.name = item.name || "";
        channel.active = item.active === true;
        channel.hasInput = item.hasInput === true;
        next.set(item.index, channel);
    }
    for (const [index, channel] of state.channels) {
        if (!next.has(index)) channel.terminal.dispose();
    }
    state.channels = next;
    if (!next.has(state.selected)) {
        state.selected = next.size ? next.keys().next().value : null;
        saveState();
    }
    if (activate) renderActiveTerminal(previous);
    renderTabs();
    return previous;
}

function applyStatus(message, activate = true) {
    state.status = message.state || "stopped";
    state.inputMode = message.inputMode === "raw" ? "raw" : "line";
    state.history = message.history && typeof message.history === "object" ? message.history : {};
    const previous = syncChannels(message.channels, activate);
    for (const channel of state.channels.values()) channel.terminal.syncInputMode();
    renderInput();
    return previous;
}

function renderInput() {
    const raw = state.inputMode === "raw";
    inputRow.hidden = raw;
    rawHint.hidden = !raw;
    output.tabIndex = raw ? 0 : -1;
    const running = state.status === "running";
    input.disabled = !usable() || state.pending !== 0;
    input.placeholder = t(running ? (usable() ? "rtt.input.placeholder" : "rtt.input.noDown") : "rtt.input.notRunning");
    selectedChannel()?.terminal.syncInputMode();
}

function showInputError(text) {
    inputError.textContent = text || "";
    inputError.hidden = !text;
}

function sentLines() {
    const sent = state.history[state.selected];
    return Array.isArray(sent) ? sent : [];
}

// Up and Down walk the channel's sent lines; the line being typed is kept as a draft below the newest one.
function recall(step) {
    const sent = sentLines();
    if (!sent.length) return;
    if (state.histPos === null) {
        if (step > 0) return;
        state.draft = input.value;
        state.histPos = sent.length;
    }
    const to = Math.min(sent.length, Math.max(0, state.histPos + step));
    state.histPos = to === sent.length ? null : to;
    state.resume = false;
    input.value = to === sent.length ? state.draft : sent[to];
}

function submit() {
    if (!api || input.disabled || state.pending !== 0 || state.selected === null) return;
    state.pending = ++state.seq;
    state.pendingChannel = state.selected;
    showInputError("");
    api.postMessage({
        type: "rttSend",
        id: state.pending,
        channel: state.selected,
        text: input.value,
        ...(state.resume && state.resumeChannel === state.selected ? { resume: true } : {})
    });
    renderInput();
}

let fitFrame = 0;
function scheduleFit() {
    if (fitFrame) return;
    fitFrame = window.requestAnimationFrame(() => {
        fitFrame = 0;
        selectedChannel()?.terminal.refresh();
    });
}

function applyAppearanceIfChanged(nextBase, zoomFactor, refreshSearch) {
    const next = scaledAppearance(nextBase, zoomFactor);
    const prevKey = appearanceSignature(state.appearance);
    const nextKey = appearanceSignature(next);
    state.baseAppearance = nextBase;
    if (prevKey === nextKey) return false;
    state.appearance = next;
    for (const channel of state.channels.values()) channel.terminal.applyAppearance(state.appearance);
    if (refreshSearch) searchBar.refreshDecorations();
    return true;
}

let themeFrame = 0;
function scheduleThemeSync() {
    if (themeFrame) return;
    themeFrame = window.requestAnimationFrame(() => {
        themeFrame = 0;
        applyAppearanceIfChanged(EmberProbeRttTerminal.readTheme(document, window), state.pageZoom?.factor || 1, true);
    });
}

const monoFamily = window.getComputedStyle(document.documentElement).getPropertyValue("--ep-mono").trim();
if (monoFamily && document.fonts) document.fonts.load("13px " + monoFamily).then(scheduleThemeSync, scheduleThemeSync);

if (typeof window.ResizeObserver === "function") {
    const resizeObserver = new window.ResizeObserver(() => scheduleFit());
    resizeObserver.observe(output);
}
if (typeof window.MutationObserver === "function") {
    const themeObserver = new window.MutationObserver(() => scheduleThemeSync());
    const config = {
        attributes: true,
        attributeFilter: ["class", "style", "data-mock-theme", "data-vscode-theme-kind"]
    };
    themeObserver.observe(document.documentElement, config);
    if (document.body) themeObserver.observe(document.body, config);
}

// Scale xterm via fontSize rather than CSS zoom so xterm mouse selection, link hit-testing and WebGL stay 1:1.
EmberProbePageZoom.create({
    target: window,
    api,
    state,
    saved: Number(saved.pageZoom),
    applyCssZoom: false,
    save: () => saveState(),
    changed: (factor) => {
        inputRow.style.setProperty("--rtt-zoom", String(factor));
        const changed = applyAppearanceIfChanged(state.baseAppearance, factor, false);
        if (changed) selectedChannel()?.terminal.refresh();
        scheduleFit();
    }
});

tabs.addEventListener("click", (event) => {
    const tab = event.target.closest?.(".tab");
    if (tab) select(Number(tab.dataset.channel));
});
inputRow.addEventListener("submit", (event) => {
    event.preventDefault();
    submit();
});
input.addEventListener("input", () => {
    state.resume = false;
    state.histPos = null;
    showInputError("");
});
input.addEventListener("keydown", (event) => {
    // Enter and arrows during IME composition belong to the IME.
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    recall(event.key === "ArrowUp" ? -1 : 1);
});

window.addEventListener("keydown", (event) => {
    const primary = IS_MAC ? event.metaKey : event.ctrlKey;
    if (primary && !event.altKey && !event.shiftKey && String(event.key || "").toLowerCase() === "f") {
        event.preventDefault();
        openSearch();
    }
});

// Clicking empty padding or output area in raw mode focuses xterm; in line mode a non-selecting click focuses #input.
output.addEventListener("mousedown", (event) => {
    if (state.inputMode === "raw" && !event.target?.closest?.(".xterm-helper-textarea")) {
        selectedChannel()?.terminal.focus();
    }
});
output.addEventListener("mouseup", (event) => {
    if (state.inputMode !== "line" || input.disabled) return;
    if (event.ctrlKey || event.metaKey) return;
    const channel = selectedChannel();
    if (channel?.terminal.hasSelection() || String(window.getSelection?.() || "")) return;
    input.focus();
});

EmberProbeMessages.connect(window, {
    rttPanelSnapshot(message) {
        const previous = selectedChannel();
        for (const channel of state.channels.values()) channel.terminal.dispose();
        state.channels = new Map();
        applyStatus(message, false);
        for (const item of message.channels || []) {
            const channel = state.channels.get(item.index);
            if (channel && item.text) channel.terminal.writeReplay(item.text);
        }
        renderActiveTerminal(previous);
    },
    rttPanelStatus(message) {
        applyStatus(message);
    },
    rttOutput(message) {
        const channel = state.channels.get(message.channel);
        if (!channel || message.generation !== channel.generation || typeof message.text !== "string") return;
        channel.terminal.write(message.text);
        if (channel.index !== state.selected && !channel.unread) {
            channel.unread = true;
            renderTabs();
        }
    },
    // A sent line leaves the box; a refused one stays, with the reason.
    rttSendResult(message) {
        if (message.id !== state.pending) return;
        state.pending = 0;
        state.resume = message.resume === true;
        state.resumeChannel = state.resume ? state.pendingChannel : null;
        if (message.ok) {
            input.value = "";
            state.histPos = null;
            showInputError("");
        } else showInputError(message.message || t("rtt.input.invalid"));
        renderInput();
        input.focus?.();
    },
    rttInputProblem(message) {
        if (message.channel === state.selected && message.generation === selectedChannel()?.generation)
            showInputError(message.message || t("rtt.input.invalid"));
    },
    rttClearRequest() {
        const channel = selectedChannel();
        if (!channel) return;
        channel.terminal.clear();
        searchBar.onCleared();
        onLinkLeave();
        api?.postMessage({ type: "rttClear", channel: channel.index });
    },
    rttFindRequest() {
        openSearch();
    }
});
renderInput();
api?.postMessage({ type: "ready" });
/* exported state, searchBar */
