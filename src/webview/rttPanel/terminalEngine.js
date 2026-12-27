"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory(require("./links"));
    else root.EmberProbeRttTerminal = factory(root.EmberProbeRttLinks);
})(globalThis, function (linksApi) {
    const MAX_PENDING_CHARS = 1024 * 1024;
    const DEFAULT_SCROLLBACK = 10000;
    const SEARCH_LIMIT = 1000;
    const REPORT_MODES = new Set([9, 1000, 1002, 1003, 1004]);
    const DEFAULT_FONT_SIZE = 13;
    const DEFAULT_FONT_FAMILY = "monospace";
    const FALLBACK_BG = "#1e1e1e";
    const FALLBACK_FG = "#cccccc";
    const FALLBACK_SELECTION = "#264f78";
    const FALLBACK_MATCH_BG = "#613214";
    const FALLBACK_ACTIVE_MATCH_BG = "#ea5c00";

    const ANSI_VARS = [
        ["black", "--vscode-terminal-ansiBlack"],
        ["red", "--vscode-terminal-ansiRed"],
        ["green", "--vscode-terminal-ansiGreen"],
        ["yellow", "--vscode-terminal-ansiYellow"],
        ["blue", "--vscode-terminal-ansiBlue"],
        ["magenta", "--vscode-terminal-ansiMagenta"],
        ["cyan", "--vscode-terminal-ansiCyan"],
        ["white", "--vscode-terminal-ansiWhite"],
        ["brightBlack", "--vscode-terminal-ansiBrightBlack"],
        ["brightRed", "--vscode-terminal-ansiBrightRed"],
        ["brightGreen", "--vscode-terminal-ansiBrightGreen"],
        ["brightYellow", "--vscode-terminal-ansiBrightYellow"],
        ["brightBlue", "--vscode-terminal-ansiBrightBlue"],
        ["brightMagenta", "--vscode-terminal-ansiBrightMagenta"],
        ["brightCyan", "--vscode-terminal-ansiBrightCyan"],
        ["brightWhite", "--vscode-terminal-ansiBrightWhite"]
    ];

    function clampByte(value) {
        return Math.max(0, Math.min(255, Math.round(value)));
    }

    function hex2(value) {
        return clampByte(value).toString(16).padStart(2, "0");
    }

    function parseRgb(raw) {
        const value = String(raw || "").trim();
        if (!value) return null;
        let match = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value);
        if (match) {
            const digits = match[1];
            if (digits.length === 3 || digits.length === 4) {
                const r = parseInt(digits[0] + digits[0], 16);
                const g = parseInt(digits[1] + digits[1], 16);
                const b = parseInt(digits[2] + digits[2], 16);
                const a = digits.length === 4 ? parseInt(digits[3] + digits[3], 16) / 255 : 1;
                return { r, g, b, a };
            }
            const r = parseInt(digits.slice(0, 2), 16);
            const g = parseInt(digits.slice(2, 4), 16);
            const b = parseInt(digits.slice(4, 6), 16);
            const a = digits.length === 8 ? parseInt(digits.slice(6, 8), 16) / 255 : 1;
            return { r, g, b, a };
        }
        match = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/i.exec(
            value
        );
        if (match) {
            const alpha = match[4] === undefined ? 1 : match[5] === "%" ? Number(match[4]) / 100 : Number(match[4]);
            if (!Number.isFinite(alpha)) return null;
            return {
                r: Number(match[1]),
                g: Number(match[2]),
                b: Number(match[3]),
                a: Math.max(0, Math.min(1, alpha))
            };
        }
        return null;
    }

    // Converts any CSS color to opaque #RRGGBB (blended against bgHex when translucent) for xterm decorations.
    function toHexColor(raw, fallbackHex, bgHex = FALLBACK_BG) {
        const color = parseRgb(raw);
        if (!color) return fallbackHex;
        if (color.a >= 0.999) return `#${hex2(color.r)}${hex2(color.g)}${hex2(color.b)}`;
        const base = parseRgb(bgHex) || { r: 30, g: 30, b: 30 };
        const mix = (fg, bg) => fg * color.a + bg * (1 - color.a);
        return `#${hex2(mix(color.r, base.r))}${hex2(mix(color.g, base.g))}${hex2(mix(color.b, base.b))}`;
    }

    function applyStyleAttributeViaCssom(element, rawValue) {
        const text = String(rawValue ?? "").trim();
        if (!text) {
            while (element.style.length) element.style.removeProperty(element.style[0]);
            return;
        }
        const next = new Map();
        for (const chunk of text.split(";")) {
            const colon = chunk.indexOf(":");
            if (colon <= 0) continue;
            const rawProp = chunk.slice(0, colon).trim();
            const prop = rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase();
            let val = chunk.slice(colon + 1).trim();
            if (!prop || !val) continue;
            let priority = "";
            if (/!important$/i.test(val)) {
                priority = "important";
                val = val.replace(/!important$/i, "").trim();
            }
            next.set(prop, [val, priority]);
        }
        for (let i = element.style.length - 1; i >= 0; i--) {
            const prop = element.style[i];
            if (!next.has(prop)) element.style.removeProperty(prop);
        }
        for (const [prop, [val, priority]] of next) element.style.setProperty(prop, val, priority);
    }

    // Keeps @xterm/xterm's dynamic <style> nodes and DomRenderer cell colors working under strict CSP
    // (style-src <cspSource> 'nonce-...'; no 'unsafe-inline').
    function installStyleCspShim(doc) {
        if (!doc || doc.__emberprobeXtermCspShim) return;
        const script = doc.currentScript || doc.querySelector?.("script[nonce]");
        const nonce = script?.nonce || script?.getAttribute?.("nonce") || "";
        doc.__emberprobeXtermCspShim = true;

        if (nonce && typeof doc.createElement === "function") {
            const originalCreateElement = doc.createElement.bind(doc);
            doc.createElement = function (tagName, options) {
                const element = originalCreateElement(tagName, options);
                if (String(tagName).toLowerCase() === "style") {
                    element.nonce = nonce;
                    element.setAttribute("nonce", nonce);
                }
                return element;
            };
        }

        const ElementCtor = doc.defaultView?.Element;
        if (ElementCtor?.prototype?.setAttribute) {
            const originalSetAttribute = ElementCtor.prototype.setAttribute;
            ElementCtor.prototype.setAttribute = function (name, value) {
                if (
                    String(name).toLowerCase() === "style" &&
                    this.style &&
                    typeof this.style.setProperty === "function"
                ) {
                    applyStyleAttributeViaCssom(this, value);
                    return;
                }
                return originalSetAttribute.call(this, name, value);
            };
        }
    }

    function readTheme(doc, win) {
        const rootStyle = win?.getComputedStyle ? win.getComputedStyle(doc.documentElement) : null;
        const bodyStyle = doc.body && win?.getComputedStyle ? win.getComputedStyle(doc.body) : null;
        const cssVar = (name) => {
            const fromRoot = rootStyle?.getPropertyValue?.(name)?.trim() || "";
            if (fromRoot) return fromRoot;
            return bodyStyle?.getPropertyValue?.(name)?.trim() || "";
        };

        const background = cssVar("--vscode-panel-background") || cssVar("--vscode-editor-background") || FALLBACK_BG;
        const foreground = cssVar("--vscode-terminal-foreground") || cssVar("--vscode-foreground") || FALLBACK_FG;
        const cursor = cssVar("--vscode-terminalCursor-foreground") || foreground;
        const cursorAccent = cssVar("--vscode-terminalCursor-background") || background;
        const selectionBackground =
            cssVar("--vscode-terminal-selectionBackground") ||
            cssVar("--vscode-editor-selectionBackground") ||
            FALLBACK_SELECTION;
        const selectionForeground = cssVar("--vscode-terminal-selectionForeground");

        const theme = { background, foreground, cursor, cursorAccent, selectionBackground };
        if (selectionForeground) theme.selectionForeground = selectionForeground;
        for (const [key, variable] of ANSI_VARS) {
            const color = cssVar(variable);
            if (color) theme[key] = color;
        }

        const mono = cssVar("--ep-mono");
        // xterm measures the cell grid on a font change. Keep the fallback until the face is ready.
        const fontFamily = mono && (!doc.fonts || doc.fonts.check("13px " + mono)) ? mono : DEFAULT_FONT_FAMILY;
        const rawSize = parseFloat(cssVar("--ep-body"));
        const fontSize = Number.isFinite(rawSize) ? Math.max(8, Math.min(32, Math.round(rawSize))) : DEFAULT_FONT_SIZE;

        const bgHex = toHexColor(background, FALLBACK_BG, FALLBACK_BG);
        const matchBackground = toHexColor(
            cssVar("--vscode-editor-findMatchHighlightBackground"),
            FALLBACK_MATCH_BG,
            bgHex
        );
        const activeMatchBackground = toHexColor(
            cssVar("--vscode-editor-findMatchBackground"),
            FALLBACK_ACTIVE_MATCH_BG,
            bgHex
        );
        const matchBorder = cssVar("--vscode-editor-findMatchHighlightBorder") || undefined;
        const activeMatchBorder = cssVar("--vscode-editor-findMatchBorder") || undefined;

        const searchDecorations = {
            matchBackground,
            ...(matchBorder ? { matchBorder } : {}),
            matchOverviewRuler: matchBackground,
            activeMatchBackground,
            ...(activeMatchBorder ? { activeMatchBorder } : {}),
            activeMatchColorOverviewRuler: activeMatchBackground
        };

        return { theme, fontFamily, fontSize, searchDecorations };
    }

    function appendPending(current, chunk) {
        let next = current + chunk;
        if (next.length > MAX_PENDING_CHARS) {
            const cut = next.length - MAX_PENDING_CHARS;
            const newline = next.indexOf("\n", cut);
            next = next.slice(newline >= 0 ? newline + 1 : cut);
        }
        return next;
    }

    function readBufferText(terminal) {
        const buffer = terminal?.buffer?.active;
        if (!buffer || buffer.length === 0) return "";
        const cursorRow = buffer.baseY + buffer.cursorY;
        let lastRow = cursorRow;
        for (let row = buffer.length - 1; row > lastRow; row--) {
            if (buffer.getLine(row)?.translateToString(true)) {
                lastRow = row;
                break;
            }
        }
        const lines = [];
        for (let row = 0; row <= lastRow && row < buffer.length; row++) {
            const line = buffer.getLine(row);
            if (!line) continue;
            const chunk = line.translateToString(true);
            if (line.isWrapped && lines.length) lines[lines.length - 1] += chunk;
            else lines.push(chunk);
        }
        return lines.join("\n");
    }

    function isLinkModifier(event, isMac) {
        return !!(isMac ? event?.metaKey : event?.ctrlKey);
    }

    function createChannelTerminal(options) {
        const {
            index,
            hostEl,
            doc,
            xterm,
            appearance,
            scrollback = DEFAULT_SCROLLBACK,
            isMac = false,
            isRawMode = () => false,
            isWritable = () => false,
            onData = () => {},
            onCopy = () => {},
            onOpenExternal = () => {},
            onOpenSource = () => {},
            onFindShortcut = () => {},
            onLinkHover = () => {},
            onLinkLeave = () => {},
            onSearchResults = () => {},
            getWebglDisabled = () => false,
            setWebglDisabled = () => {}
        } = options;

        let mounted = false;
        let disposed = false;
        let active = false;
        let replaying = 0;
        let inputEvent = null;
        let searchSelection = null;
        let pendingText = "";
        let pane = null;
        let terminal = null;
        let fitAddon = null;
        let searchAddon = null;
        let webglAddon = null;
        let webglLossDisposable = null;
        let currentAppearance = appearance;
        const disposables = [];

        function detachWebgl() {
            if (webglLossDisposable) {
                try {
                    webglLossDisposable.dispose();
                } catch {
                    /* ignore */
                }
                webglLossDisposable = null;
            }
            if (webglAddon) {
                const addon = webglAddon;
                webglAddon = null;
                try {
                    addon.dispose();
                } catch {
                    /* ignore */
                }
            }
        }

        function attachWebgl() {
            if (!mounted || !active || disposed || webglAddon || getWebglDisabled() || !xterm?.WebglAddon) return false;
            let addon = null;
            let loss = null;
            try {
                addon = new xterm.WebglAddon();
                loss = addon.onContextLoss(() => {
                    setWebglDisabled(true);
                    detachWebgl();
                });
                terminal.loadAddon(addon);
                webglAddon = addon;
                webglLossDisposable = loss;
                return true;
            } catch {
                setWebglDisabled(true);
                if (loss) {
                    try {
                        loss.dispose();
                    } catch {
                        /* ignore */
                    }
                }
                if (addon) {
                    try {
                        addon.dispose();
                    } catch {
                        /* ignore */
                    }
                }
                detachWebgl();
                return false;
            }
        }

        function handleExternalActivate(event, uri) {
            if (!isLinkModifier(event, isMac)) return;
            event?.preventDefault?.();
            onOpenExternal(uri);
        }

        function handleSourceActivate(event, match) {
            if (!isLinkModifier(event, isMac)) return;
            event?.preventDefault?.();
            onOpenSource(match);
        }

        function cursorOptions() {
            const raw = isRawMode();
            return {
                disableStdin: !(raw && isWritable()),
                cursorStyle: raw ? "block" : "bar",
                cursorInactiveStyle: raw ? "outline" : "none"
            };
        }

        function mount() {
            if (mounted || disposed || !xterm?.Terminal) return;
            pane = doc.createElement("div");
            pane.className = "terminal-pane";
            pane.dataset.channel = String(index);
            pane.hidden = !active;
            hostEl.append(pane);

            const cursor = cursorOptions();
            terminal = new xterm.Terminal({
                scrollback,
                convertEol: false,
                allowProposedApi: true,
                overviewRuler: { width: 14 },
                cursorBlink: false,
                cursorStyle: cursor.cursorStyle,
                cursorInactiveStyle: cursor.cursorInactiveStyle,
                disableStdin: cursor.disableStdin,
                fontFamily: currentAppearance.fontFamily,
                fontSize: currentAppearance.fontSize,
                lineHeight: 1.4,
                theme: currentAppearance.theme,
                linkHandler: {
                    activate: handleExternalActivate,
                    hover: (event, text) => onLinkHover(event, text),
                    leave: (event, text) => onLinkLeave(event, text)
                }
            });

            fitAddon = new xterm.FitAddon();
            // One extra match distinguishes exactly SEARCH_LIMIT from a truncated total.
            searchAddon = new xterm.SearchAddon({ highlightLimit: SEARCH_LIMIT + 1 });
            terminal.loadAddon(fitAddon);
            terminal.loadAddon(searchAddon);
            if (xterm.WebLinksAddon) {
                terminal.loadAddon(
                    new xterm.WebLinksAddon(handleExternalActivate, {
                        hover: (event, text) => onLinkHover(event, text),
                        leave: (event, text) => onLinkLeave(event, text)
                    })
                );
            }
            if (linksApi?.createSourceLinkProvider) {
                disposables.push(
                    terminal.registerLinkProvider(
                        linksApi.createSourceLinkProvider(terminal, {
                            onActivate: handleSourceActivate,
                            onHover: (event, match) => onLinkHover(event, match.text),
                            onLeave: (event, match) => onLinkLeave(event, match.text)
                        })
                    )
                );
            }

            // xterm mixes replies and user input on onData. During asynchronous replay, allow only
            // data emitted in the dispatch of a real input event. eventPhase returns to NONE after dispatch.
            for (const type of ["keydown", "keypress", "input", "paste", "compositionend"]) {
                pane.addEventListener(
                    type,
                    (event) => {
                        if (replaying) inputEvent = event;
                    },
                    true
                );
            }
            disposables.push(
                // Replayed DECSET must not enable later focus or mouse reports.
                terminal.parser.registerCsiHandler(
                    { prefix: "?", final: "h" },
                    (params) => replaying > 0 && params.some((mode) => REPORT_MODES.has(mode))
                ),
                terminal.onData((data) => {
                    if (replaying && !inputEvent?.eventPhase) return;
                    if (active && isRawMode() && isWritable()) onData(data);
                }),
                searchAddon.onDidChangeResults((results) => {
                    searchSelection = terminal.getSelectionPosition();
                    if (active)
                        onSearchResults({
                            ...results,
                            resultCount: Math.min(results.resultCount, SEARCH_LIMIT),
                            truncated: results.resultCount > SEARCH_LIMIT
                        });
                })
            );

            terminal.attachCustomKeyEventHandler((event) => {
                const primary = isMac ? event.metaKey : event.ctrlKey;
                const key = String(event.key || "").toLowerCase();
                if (primary && !event.altKey && !event.shiftKey && key === "f") {
                    if (event.type === "keydown") {
                        event.preventDefault();
                        event.stopPropagation();
                        onFindShortcut();
                    }
                    return false;
                }
                if (primary && !event.altKey && !event.shiftKey && key === "c" && terminal.hasSelection()) {
                    if (event.type === "keydown") {
                        event.preventDefault();
                        event.stopPropagation();
                        onCopy(terminal.getSelection());
                    }
                    return false;
                }
                return true;
            });

            terminal.open(pane);
            mounted = true;
            if (active) fit();
            if (pendingText) {
                const queued = pendingText;
                pendingText = "";
                writeReplay(queued);
            }
        }

        function fit() {
            if (!mounted || !active || disposed || !fitAddon || !pane || pane.hidden) return;
            if (pane.clientWidth > 0 && pane.clientHeight > 0) {
                try {
                    fitAddon.fit();
                } catch {
                    /* Ignore transient zero-sized layout states. */
                }
            }
        }

        function setActive(visible) {
            if (disposed) return;
            active = !!visible;
            if (active) {
                mount();
                if (pane) pane.hidden = false;
                fit();
                attachWebgl();
            } else {
                detachWebgl();
                if (pane) pane.hidden = true;
            }
        }

        function write(text, callback) {
            if (disposed || !text) {
                callback?.();
                return;
            }
            if (!mounted) {
                pendingText = appendPending(pendingText, text);
                callback?.();
                return;
            }
            terminal.write(text, callback);
        }

        function writeReplay(text, callback) {
            if (disposed || !text) {
                callback?.();
                return;
            }
            if (!mounted) {
                pendingText = appendPending(pendingText, text);
                callback?.();
                return;
            }
            replaying++;
            terminal.write(text, () => {
                replaying--;
                if (!replaying) inputEvent = null;
                callback?.();
            });
        }

        function changeAttachment() {
            // Silence outstanding replies immediately. Queue CAN + DECSTR and disable mouse tracking
            // after old writes so a partial escape or reporting mode cannot cross the boundary.
            writeReplay("\x18\x1b[!p\x1b[?1000l");
        }

        function clear() {
            pendingText = "";
            clearSearch();
            // CAN aborts any unfinished sequence. RIS resets the screen in write order, unlike reset().
            if (mounted) writeReplay("\x18\x1bc");
        }

        function syncInputMode() {
            if (!mounted || !terminal || disposed) return;
            const cursor = cursorOptions();
            terminal.options.disableStdin = cursor.disableStdin;
            terminal.options.cursorStyle = cursor.cursorStyle;
            terminal.options.cursorInactiveStyle = cursor.cursorInactiveStyle;
        }

        function applyAppearance(nextAppearance) {
            currentAppearance = nextAppearance;
            if (!mounted || !terminal || disposed) return;
            terminal.options.theme = nextAppearance.theme;
            if (terminal.options.fontFamily !== nextAppearance.fontFamily)
                terminal.options.fontFamily = nextAppearance.fontFamily;
            if (terminal.options.fontSize !== nextAppearance.fontSize)
                terminal.options.fontSize = nextAppearance.fontSize;
            if (active) {
                fit();
                try {
                    terminal.refresh(0, Math.max(0, terminal.rows - 1));
                } catch {
                    /* ignore */
                }
            }
        }

        function refresh() {
            if (!mounted || !active || !terminal || disposed) return;
            fit();
            try {
                terminal.refresh(0, Math.max(0, terminal.rows - 1));
            } catch {
                /* ignore */
            }
        }

        function focus() {
            if (mounted && active && terminal && !disposed) terminal.focus();
        }

        function hasSelection() {
            return !!(mounted && terminal && terminal.hasSelection());
        }

        function getSelection() {
            return mounted && terminal ? terminal.getSelection() : "";
        }

        function findNext(term, searchOptions) {
            if (!mounted || !searchAddon || disposed) return false;
            return searchAddon.findNext(term, searchOptions);
        }

        function findPrevious(term, searchOptions) {
            if (!mounted || !searchAddon || disposed) return false;
            return searchAddon.findPrevious(term, searchOptions);
        }

        function clearSearch() {
            if (!mounted || !searchAddon || disposed) return;
            searchAddon.clearDecorations();
            const current = terminal.getSelectionPosition();
            if (
                searchSelection &&
                current &&
                current.start.x === searchSelection.start.x &&
                current.start.y === searchSelection.start.y &&
                current.end.x === searchSelection.end.x &&
                current.end.y === searchSelection.end.y
            )
                terminal.clearSelection();
            searchSelection = null;
        }

        function flush() {
            if (!mounted || !terminal || disposed) return Promise.resolve();
            return new Promise((resolve) => terminal.write("", resolve));
        }

        function getText() {
            if (!mounted || !terminal) return pendingText;
            return readBufferText(terminal);
        }

        function dispose() {
            if (disposed) return;
            disposed = true;
            active = false;
            detachWebgl();
            for (const item of disposables.splice(0)) {
                try {
                    item.dispose();
                } catch {
                    /* ignore */
                }
            }
            if (terminal) {
                try {
                    terminal.dispose();
                } catch {
                    /* ignore */
                }
                terminal = null;
            }
            fitAddon = null;
            searchAddon = null;
            pane?.remove();
            pane = null;
            mounted = false;
            pendingText = "";
        }

        return {
            get mounted() {
                return mounted;
            },
            get webglActive() {
                return !!webglAddon;
            },
            get terminal() {
                return terminal;
            },
            get pane() {
                return pane;
            },
            mount,
            setActive,
            write,
            writeReplay,
            changeAttachment,
            clear,
            syncInputMode,
            applyAppearance,
            refresh,
            fit,
            focus,
            hasSelection,
            getSelection,
            findNext,
            findPrevious,
            clearSearch,
            flush,
            getText,
            dispose
        };
    }

    return {
        createChannelTerminal,
        installStyleCspShim,
        readTheme,
        toHexColor
    };
});
