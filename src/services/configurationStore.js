"use strict";
const { frontendConfiguration, FRONTEND_PREFERENCE_KEYS, FRONTEND_PREFERENCE_PREFIX } = require("./frontendSettings");
const fs = require("fs");
const { configuredFrequencyHz } = require("../samplingFrequency");
const path = require("path");
const { isDeepStrictEqual } = require("node:util");
const { createSchemaValidator } = require("../schemaValidator");
const { ELF_EXTENSIONS } = require("../hardware/targetDetection");
const { SETTINGS, SETTING_SCHEMAS, HOST_CONFIRMATION_KEYS, AGENT_FORBIDDEN_KEYS } = require("../workspaceSettings");
const { normalizeRttSettings, resolveControlBlock } = require("../rttControlBlock");
const { resolvePrettyPrinting } = require("./prettyPrinting");
const { createDefaultBackendRouter } = require("../backends");
const { configuredBackend, configuredNativeHelper } = require("./hardwareBackend");

const STATE_KEYS = { elf: "elfPath", svd: "svdPath", mcu: "mcuCore", debugger: "debugger", iocPath: "iocPath" };
let validateSettings;

function normalizeConfigKey(key) {
    if (typeof key !== "string") return "";
    return key.startsWith("emberprobe.") ? key.slice("emberprobe.".length) : key;
}

function normalizeCfgName(key, value) {
    if (typeof value !== "string") return value;
    const prefix = key === "mcu" ? "target/" : "interface/";
    return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function normalizeSetting(key, value, router) {
    // Normalize values from callers that serialize these settings as strings.
    if ((key === "sampleFrequencyHz" || key === "tclPort") && typeof value === "string" && value.trim())
        return Number(value);
    if (typeof router?.normalizeSetting === "function") return router.normalizeSetting(key, value);
    return value;
}

function validateSettingBehavior(settings, workspace, router) {
    const frequency = settings.sampleFrequencyHz;
    if (
        frequency !== undefined &&
        (!Number.isFinite(frequency) || Math.abs(frequency * 10 - Math.round(frequency * 10)) >= 1e-8)
    )
        throw Object.assign(new Error("Sampling frequency must be in 0.1 Hz steps"), { code: "INVALID_CONFIG_VALUE" });
    if (settings["rtt.channels"] !== undefined) normalizeRttSettings({ channels: settings["rtt.channels"] });
    const controlBlockAddress = settings["rtt.controlBlockAddress"];
    if (controlBlockAddress) resolveControlBlock({ settings: { controlBlockAddress } });
    const searchRange = settings["rtt.searchRange"];
    if (searchRange && Object.keys(searchRange).length) resolveControlBlock({ settings: { searchRange } });
    const logDir = settings["rtt.logFile.directory"];
    if (
        logDir &&
        !fs.statSync(path.resolve(workspace || process.cwd(), logDir), { throwIfNoEntry: false })?.isDirectory()
    )
        throw Object.assign(new Error("The RTT log directory must exist"), { code: "INVALID_CONFIG_VALUE" });
    if (typeof router?.validateSettings === "function") {
        router.validateSettings(settings, workspace);
    }
    if (settings.prettyPrinterFiles)
        resolvePrettyPrinting({}, { prettyPrinterFiles: settings.prettyPrinterFiles }, workspace);
}

class ConfigurationStore {
    constructor(options) {
        this.vscode = options.vscode;
        this.context = options.context;
        this.cacheKeys = options.cacheKeys;
        this.cleanPath = options.cleanPath;
        this.isSafeCfg = options.isSafeCfg;
        this.onChanged = options.onChanged || (() => {});
        this.beforeChange = options.beforeChange || (() => {});
        this.t = options.t || ((key) => key);
        this.fullAccess = options.fullAccess || (() => false);
        this.getBackendRouter = options.getBackendRouter || null;
        this.getBackendRegistry = options.getBackendRegistry || null;
        this.getMaxFrequencyHz = options.getMaxFrequencyHz || null;
        this._fallbackRouter = null;
        this.revision = 0;
    }

    _router() {
        return (
            this.getBackendRouter?.() ||
            (this._fallbackRouter ??= createDefaultBackendRouter({ _context: this.context }, { vscode: this.vscode }))
        );
    }

    /** @returns {Record<string, any>} */
    snapshot() {
        const cfg = frontendConfiguration(this.vscode);
        const folder = this.vscode.workspace.workspaceFolders?.[0];
        const resource = folder ? frontendConfiguration(this.vscode, folder.uri) : cfg;
        let maxFrequencyHz;
        if (this.getMaxFrequencyHz && !this._resolvingMaxFreq) {
            this._resolvingMaxFreq = true;
            try {
                maxFrequencyHz = this.getMaxFrequencyHz();
            } finally {
                this._resolvingMaxFreq = false;
            }
        }
        return {
            ...Object.fromEntries(
                Object.entries(SETTINGS).map(([key, definition]) => [
                    key,
                    (definition.scope === "resource" ? resource : cfg).get(key, definition.default)
                ])
            ),
            elf: this.context.workspaceState.get(this.cacheKeys.elfPath) || "",
            debugger: this.context.workspaceState.get(this.cacheKeys.debugger) || "",
            mcu: this.context.workspaceState.get(this.cacheKeys.mcuCore) || "",
            svd: this.context.workspaceState.get(this.cacheKeys.svdPath) || "",
            probeSerial: "",
            backend: configuredBackend(cfg, this.getBackendRegistry?.(), this.context.workspaceState),
            probeRsNativePath: configuredNativeHelper(cfg),
            iocPath: this.context.workspaceState.get("mcu.iocPath") || "",
            sampleFrequencyHz: configuredFrequencyHz(cfg, maxFrequencyHz)
        };
    }

    /** @param {string | readonly string[]} [extension] accepted lowercase extensions */
    workspacePath(value, extension) {
        if (value === "") return "";
        const workspace = this.vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!workspace) {
            throw Object.assign(new Error("Open a workspace first"), { code: "NO_WORKSPACE" });
        }
        const resolved = path.resolve(workspace, String(value));
        if (!fs.existsSync(resolved)) {
            throw Object.assign(new Error(`File does not exist: ${resolved}`), { code: "FILE_NOT_FOUND" });
        }
        const workspaceReal = fs.realpathSync(workspace);
        const resolvedReal = fs.realpathSync(resolved);
        const relative = path.relative(workspaceReal, resolvedReal);
        if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
            throw Object.assign(new Error("Path must be inside the current workspace"), {
                code: "PATH_OUTSIDE_WORKSPACE"
            });
        }
        const extensions = extension ? [extension].flat() : [];
        if (extensions.length && !extensions.includes(path.extname(resolvedReal).toLowerCase())) {
            throw Object.assign(new Error(`Expected a ${extensions.join(" / ")} file`), { code: "INVALID_FILE_TYPE" });
        }
        return this.cleanPath(resolvedReal);
    }

    async confirmSettings(operations) {
        const hasChannelModes = operations.some(
            ({ key, value }) => key === "rtt.channels" && value.some((channel) => channel.mode !== undefined)
        );
        const protectedOperations = operations.filter(
            ({ key }) => HOST_CONFIRMATION_KEYS.has(key) || (key === "rtt.channels" && hasChannelModes)
        );
        if (!protectedOperations.length) return;
        if (this.fullAccess()) return;
        const approve = this.t("agent.settingsApprove");
        const changes = protectedOperations.map(
            ({ key, value, target }) =>
                `emberprobe.${key} = ${JSON.stringify(value)} (${this.t(target === "globalValue" ? "agent.settingsUser" : "agent.settingsWorkspace")})`
        );
        const detail = [];
        if (protectedOperations.some(({ key }) => HOST_CONFIRMATION_KEYS.has(key)))
            detail.push(this.t("agent.settingsEffects"));
        if (hasChannelModes) detail.push(this.t("agent.settingsRttMode"));
        detail.push(...changes);
        if (protectedOperations.some(({ key, value }) => key === "experimental.externalGdb.enabled" && value === false))
            detail.push(this.t("agent.settingsExternalStop"));
        const choice = await this.vscode.window?.showWarningMessage?.(
            this.t("agent.settingsTitle"),
            { modal: true, detail: detail.join("\n\n") },
            approve
        );
        if (choice !== approve)
            throw Object.assign(new Error("The user did not approve the settings in VS Code"), {
                code: "CONFIRMATION_DENIED"
            });
    }

    update(values, context, checkSelection = undefined) {
        const pending = (this.updateQueue || Promise.resolve()).then(() =>
            this.commit(values, context, checkSelection)
        );
        // A rejected transaction must not poison the queue for subsequent updates.
        this.updateQueue = pending.catch(() => {});
        return pending;
    }

    async commit(values, context, checkSelection = undefined) {
        checkSelection?.();
        if (!values || typeof values !== "object" || Array.isArray(values))
            throw Object.assign(new Error("Configuration values must be an object"), { code: "INVALID_CONFIG_VALUE" });
        const cfg = this.vscode.workspace.getConfiguration("emberprobe");
        const folder = this.vscode.workspace.workspaceFolders?.[0];
        const workspace = folder?.uri.fsPath;
        const assertCurrent = () => {
            if (
                context?.aborted ||
                this.vscode.workspace.isTrusted === false ||
                this.vscode.workspace.workspaceFolders?.[0]?.uri.fsPath !== workspace
            )
                throw Object.assign(new Error("The caller disconnected or workspace changed before saving"), {
                    code: "CONFIG_UPDATE_CANCELLED"
                });
        };
        assertCurrent();
        const operations = [];
        const state = this.context.workspaceState;
        const addState = (key, value) => {
            const storageKey = this.cacheKeys[STATE_KEYS[key]];
            const previous = state.get(storageKey);
            if (isDeepStrictEqual(previous, value)) return;
            operations.push({
                key,
                value,
                previous,
                read: () => state.get(storageKey),
                write: (v) => state.update(storageKey, v)
            });
        };
        const targets = this.vscode.ConfigurationTarget;
        const addSetting = (key, value) => {
            const scope = SETTINGS[key].scope;
            const resource = scope === "resource" && folder;
            const scoped = resource ? this.vscode.workspace.getConfiguration("emberprobe", folder.uri) : cfg;
            const useFolder =
                resource && this.vscode.workspace.workspaceFolders.length > 1 && targets.WorkspaceFolder !== undefined;
            const [target, level] =
                scope === "machine"
                    ? ["globalValue", targets.Global]
                    : useFolder
                      ? ["workspaceFolderValue", targets.WorkspaceFolder]
                      : ["workspaceValue", targets.Workspace];
            const read = () => (typeof scoped.inspect === "function" ? scoped.inspect(key)?.[target] : scoped.get(key));
            const previous = read();
            // Compare the actual write scope. Inherited defaults and releasing an external hold are significant.
            if (scoped.inspect && key !== "experimental.externalGdb.enabled" && isDeepStrictEqual(previous, value))
                return;
            operations.push({ key, value, target, previous, read, write: (v) => scoped.update(key, v, level) });
        };
        const router = this._router();
        const settings = {};
        const seenKeys = new Set();
        for (const [rawKey, value] of Object.entries(values)) {
            const key = normalizeConfigKey(rawKey);
            if (!key)
                throw Object.assign(new Error("Unsupported configuration key: " + rawKey), {
                    code: "UNSUPPORTED_CONFIG"
                });
            if (seenKeys.has(key))
                throw Object.assign(new Error(`Duplicate configuration key: ${key}`), {
                    code: "INVALID_CONFIG_VALUE"
                });
            seenKeys.add(key);
            if (AGENT_FORBIDDEN_KEYS.has(key))
                throw Object.assign(
                    new Error(`Configuration key cannot be modified through the Agent Bridge: ${key}`),
                    {
                        code: "CONFIG_KEY_FORBIDDEN",
                        retryable: false
                    }
                );
            if (Object.hasOwn(SETTINGS, key)) settings[key] = normalizeSetting(key, value, router);
            else if (!Object.hasOwn(STATE_KEYS, key))
                throw Object.assign(new Error("Unsupported configuration key: " + rawKey), {
                    code: "UNSUPPORTED_CONFIG"
                });
            else if (key === "iocPath")
                addState(key, await require("./cubemxEnvironment").workspaceIoc(this.vscode, value));
            else if (key === "elf") addState(key, this.workspacePath(value, ELF_EXTENSIONS));
            else if (key === "svd") addState(key, this.workspacePath(value, ".svd"));
            else if (key === "debugger" || key === "mcu") {
                const normalized = normalizeCfgName(key, value);
                if (!this.isSafeCfg(normalized))
                    throw Object.assign(
                        new Error(
                            key === "mcu"
                                ? "Invalid mcu configuration name (expected OpenOCD target script name without 'target/' prefix, e.g. 'stm32h7x.cfg')"
                                : "Invalid debugger configuration name (expected OpenOCD interface script name without 'interface/' prefix, e.g. 'cmsis-dap.cfg')"
                        ),
                        {
                            code: key === "mcu" ? "INVALID_MCU" : "INVALID_DEBUGGER"
                        }
                    );
                addState(key, normalized);
            }
        }
        validateSettings ||= createSchemaValidator().getValidator({ type: "object", properties: SETTING_SCHEMAS });
        const validation = validateSettings(settings);
        if (!validation.valid)
            throw Object.assign(new Error(validation.errorMessage), { code: "INVALID_CONFIG_VALUE" });
        validateSettingBehavior(settings, workspace, router);
        for (const [key, value] of Object.entries(settings)) addSetting(key, value);
        assertCurrent();
        checkSelection?.();
        if (!operations.length) return this.snapshot();
        const changes = Object.fromEntries(operations.map(({ key, value }) => [key, value]));
        await this.beforeChange(changes);
        assertCurrent();
        checkSelection?.();
        await this.confirmSettings(operations);
        await this.beforeChange(changes);
        assertCurrent();
        // Check immediately before the first write. The transaction itself can change the selection.
        checkSelection?.();
        if (operations.some(({ read, previous }) => !isDeepStrictEqual(read(), previous)))
            throw Object.assign(new Error("A setting changed before saving"), { code: "CONFIG_UPDATE_STALE" });
        const applied = [];
        try {
            for (const operation of operations) {
                assertCurrent();
                applied.push(operation);
                await operation.write(operation.value);
            }
        } catch (cause) {
            const rollbackErrors = [];
            for (const operation of applied.reverse()) {
                try {
                    await operation.write(operation.previous);
                } catch (error) {
                    rollbackErrors.push({ key: operation.key, message: error.message });
                }
            }
            try {
                await this.onChanged(changes);
            } catch (error) {
                rollbackErrors.push({ key: "notification", message: error.message });
            }
            throw Object.assign(new Error("Configuration update failed: " + cause.message), {
                code: "CONFIG_UPDATE_FAILED",
                cause,
                details: { rollbackErrors, actual: this.snapshot() }
            });
        }
        this.revision++;
        await this.onChanged(changes);
        return this.snapshot();
    }

    async resetWorkspace() {
        const state = this.context.workspaceState;
        const changes = { reset: true, elf: "", svd: "", mcu: "", debugger: "", iocPath: "" };
        await this.beforeChange(changes);
        const folderToolchainKeys = (this.vscode.workspace.workspaceFolders || [])
            .map((folder) => folder?.uri?.toString?.())
            .filter(Boolean)
            .map((uri) => `emberprobeToolchain:${uri}`);
        const stateKeys = [
            ...["backend", "nearDapSelection", ...Object.values(STATE_KEYS)]
                .map((name) => this.cacheKeys[name])
                .filter(Boolean),
            ...FRONTEND_PREFERENCE_KEYS.map((key) => FRONTEND_PREFERENCE_PREFIX + key),
            ...folderToolchainKeys
        ];
        const clearedStateKeys = [];
        for (const key of stateKeys) {
            if (state.get(key) !== undefined) {
                await state.update(key, undefined);
                clearedStateKeys.push(key);
            }
        }
        const targets = this.vscode.ConfigurationTarget;
        const clearedSettings = [];
        const cfg = this.vscode.workspace.getConfiguration("emberprobe");
        const settingKeys = Object.keys(SETTINGS);
        if (targets?.Workspace !== undefined && typeof cfg.inspect === "function") {
            for (const key of settingKeys) {
                if (cfg.inspect(key)?.workspaceValue !== undefined) {
                    await cfg.update(key, undefined, targets.Workspace);
                    clearedSettings.push(key);
                }
            }
        }
        if (targets?.WorkspaceFolder !== undefined) {
            for (const folder of this.vscode.workspace.workspaceFolders || []) {
                const scoped = this.vscode.workspace.getConfiguration("emberprobe", folder.uri);
                if (typeof scoped.inspect !== "function") continue;
                for (const key of settingKeys) {
                    if (scoped.inspect(key)?.workspaceFolderValue !== undefined) {
                        await scoped.update(key, undefined, targets.WorkspaceFolder);
                        clearedSettings.push(`${folder.name || folder.uri.fsPath}:${key}`);
                    }
                }
            }
        }
        this.revision++;
        await this.onChanged(changes);
        return { clearedStateKeys, clearedSettings };
    }
}

module.exports = { ConfigurationStore };
