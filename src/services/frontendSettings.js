"use strict";
const i18n = require("../i18n");

// Extension hosts have one workspace. Keep VS Code's configuration and inspect() untouched.
const states = new WeakMap();
const keys = new Set([
    "openocdPath",
    "probeRsChip",
    "samplingAdapterSpeedKhz",
    "sampleFrequencyHz",
    "rtt.timestamps",
    "rtt.channels",
    "cubemxPath",
    "cubemx2Path",
    "flash.buildBeforeFlash"
]);
function bindFrontendSettings(vscode, state) {
    states.set(vscode.workspace, state);
}
function explicit(config, key) {
    const info = config?.inspect?.(key);
    return info?.workspaceFolderValue ?? info?.workspaceValue ?? info?.globalValue;
}
function frontendConfiguration(vscode, resource = undefined) {
    const config = vscode?.workspace?.getConfiguration?.("emberprobe", resource);
    const state = states.get(vscode?.workspace);
    if (!config) return config;
    // Expose only the read side of WorkspaceConfiguration to frontend consumers.
    return {
        inspect: config.inspect?.bind(config),
        has: config.has?.bind(config),
        get(key, fallback) {
            if (state && keys.has(key) && explicit(config, key) === undefined) {
                const value = state.get("mcu.preference." + key);
                if (value !== undefined) return value;
            }
            return typeof config.get === "function" ? config.get(key, fallback) : fallback;
        }
    };
}
function checkPreference(vscode, key, value) {
    if (!keys.has(key)) throw new Error("Unknown preference " + key);
    const fixed = explicit(vscode.workspace.getConfiguration("emberprobe"), key);
    if (fixed !== undefined && JSON.stringify(fixed) !== JSON.stringify(value)) {
        const params = { key: "emberprobe." + key };
        throw Object.assign(
            new Error(i18n.t(i18n.matchVscodeLang(vscode.env?.language || "en"), "neardap.settingConflict", params)),
            { code: "SETTING_CONFLICT", i18nKey: "neardap.settingConflict", params }
        );
    }
    return fixed === undefined;
}
async function savePreference(vscode, key, value) {
    if (!keys.has(key)) throw new Error("Unknown preference " + key);
    const config = vscode.workspace.getConfiguration("emberprobe");
    if (typeof config?.updatePreference === "function") {
        await config.updatePreference(key, value);
        await states.get(vscode.workspace)?.update("mcu.preference." + key, value);
        return;
    }
    if (checkPreference(vscode, key, value)) await states.get(vscode.workspace).update("mcu.preference." + key, value);
}
const FRONTEND_PREFERENCE_PREFIX = "mcu.preference.";
const FRONTEND_PREFERENCE_KEYS = Object.freeze([...keys]);
module.exports = {
    FRONTEND_PREFERENCE_PREFIX,
    FRONTEND_PREFERENCE_KEYS,
    explicit,
    bindFrontendSettings,
    frontendConfiguration,
    checkPreference,
    savePreference
};
