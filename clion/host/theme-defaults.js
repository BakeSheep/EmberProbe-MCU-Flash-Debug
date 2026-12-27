"use strict";

const fs = require("fs");
const path = require("path");

const BASE_DARK_VARS = Object.freeze({
    "font-family": '"Segoe WPC", "Segoe UI", system-ui, "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
    "editor-font-family": 'Consolas, "Courier New", monospace',
    "font-size": "13px",
    foreground: "#cccccc",
    disabledForeground: "#868686",
    descriptionForeground: "#9d9d9d",
    errorForeground: "#f85149",
    focusBorder: "#0078d4",
    "widget-border": "#313131",
    "widget-shadow": "rgba(0, 0, 0, 0.36)",
    "editor-background": "#1f1f1f",
    "editor-foreground": "#cccccc",
    "editorWidget-background": "#202020",
    "editorWidget-border": "#313131",
    "editorError-foreground": "#f14c4c",
    "editorWarning-foreground": "#cca700",
    "editorInfo-foreground": "#75beff",
    "sideBar-background": "#181818",
    "sideBar-foreground": "#cccccc",
    "sideBar-border": "#2b2b2b",
    "panel-background": "#181818",
    "panel-border": "#2b2b2b",
    "input-background": "#313131",
    "input-foreground": "#cccccc",
    "input-border": "#3c3c3c",
    "dropdown-background": "#313131",
    "dropdown-foreground": "#cccccc",
    "dropdown-border": "#3c3c3c",
    "button-background": "#0078d4",
    "button-foreground": "#ffffff",
    "button-hoverBackground": "#026ec1",
    "button-secondaryBackground": "#313131",
    "button-secondaryForeground": "#cccccc",
    "button-secondaryHoverBackground": "#3c3c3c",
    "badge-background": "#616161",
    "badge-foreground": "#f8f8f8",
    "list-hoverBackground": "#2a2d2e",
    "list-activeSelectionBackground": "#04395e",
    "list-activeSelectionForeground": "#ffffff",
    "terminal-background": "#181818",
    "terminal-foreground": "#cccccc",
    "terminal-ansiBlack": "#000000",
    "terminal-ansiRed": "#cd3131",
    "terminal-ansiGreen": "#0dbc79",
    "terminal-ansiYellow": "#e5e510",
    "terminal-ansiBlue": "#2472c8",
    "terminal-ansiMagenta": "#bc3fbc",
    "terminal-ansiCyan": "#11a8cd",
    "terminal-ansiWhite": "#e5e5e5",
    "terminal-ansiBrightBlack": "#666666",
    "terminal-ansiBrightRed": "#f14c4c",
    "terminal-ansiBrightGreen": "#23d18b",
    "terminal-ansiBrightYellow": "#f5f543",
    "terminal-ansiBrightBlue": "#3b8eea",
    "terminal-ansiBrightMagenta": "#d670d6",
    "terminal-ansiBrightCyan": "#29b8db",
    "terminal-ansiBrightWhite": "#e5e5e5"
});

const BASE_LIGHT_VARS = Object.freeze({
    "font-family": '"Segoe WPC", "Segoe UI", system-ui, "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
    "editor-font-family": 'Consolas, "Courier New", monospace',
    "font-size": "13px",
    foreground: "#3b3b3b",
    disabledForeground: "#999999",
    descriptionForeground: "#6e6e6e",
    errorForeground: "#c72e0f",
    focusBorder: "#005fb8",
    "widget-border": "#e5e5e5",
    "widget-shadow": "rgba(0, 0, 0, 0.16)",
    "editor-background": "#ffffff",
    "editor-foreground": "#3b3b3b",
    "editorWidget-background": "#f8f8f8",
    "editorWidget-border": "#e5e5e5",
    "editorError-foreground": "#e51400",
    "editorWarning-foreground": "#bf8803",
    "editorInfo-foreground": "#1a85ff",
    "sideBar-background": "#f8f8f8",
    "sideBar-foreground": "#3b3b3b",
    "sideBar-border": "#e5e5e5",
    "panel-background": "#f8f8f8",
    "panel-border": "#e5e5e5",
    "input-background": "#ffffff",
    "input-foreground": "#3b3b3b",
    "input-border": "#cecece",
    "dropdown-background": "#ffffff",
    "dropdown-foreground": "#3b3b3b",
    "dropdown-border": "#cecece",
    "button-background": "#005fb8",
    "button-foreground": "#ffffff",
    "button-hoverBackground": "#0258a8",
    "button-secondaryBackground": "#e5e5e5",
    "button-secondaryForeground": "#3b3b3b",
    "button-secondaryHoverBackground": "#d6d6d6",
    "badge-background": "#cccccc",
    "badge-foreground": "#333333",
    "list-hoverBackground": "#f2f2f2",
    "list-activeSelectionBackground": "#e4e6f1",
    "list-activeSelectionForeground": "#333333",
    "terminal-background": "#f8f8f8",
    "terminal-foreground": "#3b3b3b",
    "terminal-ansiBlack": "#000000",
    "terminal-ansiRed": "#cd3131",
    "terminal-ansiGreen": "#008000",
    "terminal-ansiYellow": "#949800",
    "terminal-ansiBlue": "#0451a5",
    "terminal-ansiMagenta": "#bc05bc",
    "terminal-ansiCyan": "#0598bc",
    "terminal-ansiWhite": "#555555",
    "terminal-ansiBrightBlack": "#666666",
    "terminal-ansiBrightRed": "#cd3131",
    "terminal-ansiBrightGreen": "#14ce14",
    "terminal-ansiBrightYellow": "#b5ba00",
    "terminal-ansiBrightBlue": "#0451a5",
    "terminal-ansiBrightMagenta": "#bc05bc",
    "terminal-ansiBrightCyan": "#0598bc",
    "terminal-ansiBrightWhite": "#a5a5a5"
});

const colorCache = new Map();

function normalizeVarName(key) {
    const raw = String(key || "").trim();
    if (!raw) return "";
    const stripped = raw.startsWith("--vscode-") ? raw.slice("--vscode-".length) : raw;
    return stripped.replace(/\./g, "-").replace(/[^a-zA-Z0-9_-]/g, "");
}

function loadVendorColors(kind, extensionRoot) {
    const fileName = kind === "light" ? "light-modern-colors.json" : "dark-modern-colors.json";
    const candidates = [
        extensionRoot ? path.join(extensionRoot, "mockup", "vendor", fileName) : null,
        path.resolve(__dirname, "..", "..", "mockup", "vendor", fileName)
    ].filter(Boolean);
    for (const candidate of candidates) {
        if (colorCache.has(candidate)) return colorCache.get(candidate);
        try {
            const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
            if (parsed && typeof parsed === "object") {
                colorCache.set(candidate, parsed);
                return parsed;
            }
        } catch {
            // Fall back to embedded defaults.
        }
    }
    return {};
}

function sanitizeCssValue(value) {
    return String(value ?? "")
        .replace(/[;{}<>]/g, "")
        .trim();
}

/**
 * Builds `:root { --vscode-*: ...; }` CSS from the base palette, vendor colors, and IDE overrides.
 * @param {"dark" | "light"} [kind]
 * @param {Record<string, string>} [overrides]
 * @param {string} [extensionRoot]
 */
function buildThemeCss(kind = "dark", overrides = {}, extensionRoot = undefined) {
    const scheme = kind === "light" ? "light" : "dark";
    const base = scheme === "light" ? BASE_LIGHT_VARS : BASE_DARK_VARS;
    const vendor = loadVendorColors(scheme, extensionRoot);
    const merged = new Map();

    for (const [key, value] of Object.entries(base)) {
        const name = normalizeVarName(key);
        if (name) merged.set(name, sanitizeCssValue(value));
    }
    for (const [key, value] of Object.entries(vendor)) {
        const name = normalizeVarName(key);
        if (name && value) merged.set(name, sanitizeCssValue(value));
    }
    if (overrides && typeof overrides === "object") {
        for (const [key, value] of Object.entries(overrides)) {
            const name = normalizeVarName(key);
            if (name && value !== undefined && value !== null) {
                const cleaned = sanitizeCssValue(value);
                if (cleaned) merged.set(name, cleaned);
            }
        }
    }

    const lines = [`color-scheme: ${scheme};`];
    for (const [name, value] of merged.entries()) {
        lines.push(`--vscode-${name}: ${value};`);
    }
    return `:root {\n${lines.map((line) => "  " + line).join("\n")}\n}\nbody {\n  color: var(--vscode-foreground);\n  background: var(--vscode-sideBar-background);\n  font-family: var(--vscode-font-family);\n  font-size: var(--vscode-font-size);\n}
dialog.emberprobe-clion-offline {
  box-sizing: border-box;
  width: min(340px, calc(100% - 32px));
  padding: 14px 18px;
  border: 1px solid var(--vscode-widget-border);
  border-radius: 8px;
  box-shadow: 0 6px 24px var(--vscode-widget-shadow);
  background: var(--vscode-editorWidget-background);
  color: var(--vscode-foreground);
  font: inherit;
  line-height: 1.5;
  white-space: pre-line;
  overflow-wrap: anywhere;
}
dialog.emberprobe-clion-offline::first-line { font-weight: 600; line-height: 2; }
dialog.emberprobe-clion-offline::backdrop { background: rgba(0, 0, 0, 0.42); }`;
}

module.exports = { buildThemeCss, normalizeVarName, BASE_DARK_VARS, BASE_LIGHT_VARS };
