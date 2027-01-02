"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const Module = require("module");
const path = require("path");
const { EventEmitter: NodeEventEmitter } = require("events");
const { FileMemento } = require("./state-store");

class Disposable {
    constructor(callOnDispose = () => {}) {
        this._callOnDispose = callOnDispose;
        this._disposed = false;
    }

    dispose() {
        if (this._disposed) return;
        this._disposed = true;
        try {
            return this._callOnDispose();
        } catch {
            return undefined;
        }
    }

    static from(...disposables) {
        return new Disposable(() => {
            for (const item of disposables) item?.dispose?.();
        });
    }
}

class EventEmitter {
    constructor() {
        this._emitter = new NodeEventEmitter();
        this._emitter.setMaxListeners(128);
        this.event = (listener, thisArgs) => {
            const bound = thisArgs ? listener.bind(thisArgs) : listener;
            this._emitter.on("fire", bound);
            return new Disposable(() => this._emitter.off("fire", bound));
        };
    }

    fire(value) {
        this._emitter.emit("fire", value);
    }

    dispose() {
        this._emitter.removeAllListeners("fire");
    }
}

class Uri {
    constructor(scheme, authority, uriPath, query, fragment, fsPath) {
        this.scheme = scheme || "file";
        this.authority = authority || "";
        this.path = uriPath || "";
        this.query = query || "";
        this.fragment = fragment || "";
        this.fsPath = fsPath !== undefined ? fsPath : this.scheme === "file" ? uriPathToFsPath(this.path) : this.path;
    }

    static file(filePath) {
        const resolved = path.resolve(String(filePath || ""));
        const normalized = resolved.replace(/\\/g, "/");
        const uriPath = /^[A-Za-z]:\//.test(normalized) ? "/" + normalized : normalized;
        return new Uri("file", "", uriPath, "", "", resolved);
    }

    static parse(value) {
        const raw = String(value || "");
        if (/^file:\/\//i.test(raw)) {
            const parsed = new URL(raw);
            let p = decodeURIComponent(parsed.pathname);
            if (/^\/[A-Za-z]:/.test(p) && process.platform === "win32") p = p.slice(1);
            return new Uri(
                "file",
                parsed.host || "",
                parsed.pathname,
                parsed.search.slice(1),
                parsed.hash.slice(1),
                path.normalize(p)
            );
        }
        try {
            const parsed = new URL(raw);
            return new Uri(
                parsed.protocol.replace(/:$/, ""),
                parsed.host || "",
                parsed.pathname,
                parsed.search.slice(1),
                parsed.hash.slice(1),
                parsed.pathname
            );
        } catch {
            return Uri.file(raw);
        }
    }

    static joinPath(base, ...segments) {
        if (base.scheme === "file") return Uri.file(path.join(base.fsPath, ...segments));
        const joined = path.posix.join(base.path, ...segments);
        return new Uri(base.scheme, base.authority, joined, base.query, base.fragment, joined);
    }

    with(change = {}) {
        const scheme = change.scheme ?? this.scheme;
        const authority = change.authority ?? this.authority;
        const uriPath = change.path ?? this.path;
        const query = change.query ?? this.query;
        const fragment = change.fragment ?? this.fragment;
        const fsPath = scheme === "file" ? uriPathToFsPath(uriPath) : uriPath;
        return new Uri(scheme, authority, uriPath, query, fragment, fsPath);
    }

    toString() {
        if (this.scheme === "file") {
            const normalized = String(this.path || "").replace(/\\/g, "/");
            const prefix = normalized.startsWith("/") ? "file://" : "file:///";
            return `${prefix}${encodeURI(normalized).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
        }
        const auth = this.authority ? `//${this.authority}` : "";
        const q = this.query ? `?${this.query}` : "";
        const f = this.fragment ? `#${this.fragment}` : "";
        return `${this.scheme}:${auth}${this.path}${q}${f}`;
    }
}

function uriPathToFsPath(uriPath) {
    let p = String(uriPath || "");
    if (process.platform === "win32" && /^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return path.normalize(p);
}

class Position {
    constructor(line, character) {
        this.line = Number(line) || 0;
        this.character = Number(character) || 0;
    }
}

class Range {
    constructor(start, end, endLine, endCharacter) {
        if (start instanceof Position) {
            this.start = start;
            this.end = end instanceof Position ? end : start;
        } else {
            this.start = new Position(start, end);
            this.end = new Position(endLine, endCharacter);
        }
    }
}

class Location {
    constructor(uri, rangeOrPosition) {
        this.uri = uri;
        this.range = rangeOrPosition instanceof Range ? rangeOrPosition : new Range(rangeOrPosition, rangeOrPosition);
    }
}

class RelativePattern {
    constructor(base, pattern) {
        this.base = base;
        this.baseUri = base instanceof Uri ? base : base?.uri || Uri.file(String(base || ""));
        this.pattern = String(pattern || "");
    }
}

class SourceBreakpoint {
    constructor(location, enabled = true, condition, hitCondition, logMessage) {
        this.id = `sb-${Math.random().toString(36).slice(2, 10)}`;
        this.location = location;
        this.enabled = enabled !== false;
        this.condition = condition;
        this.hitCondition = hitCondition;
        this.logMessage = logMessage;
    }
}

class FunctionBreakpoint {
    constructor(functionName, enabled = true, condition, hitCondition, logMessage) {
        this.id = `fb-${Math.random().toString(36).slice(2, 10)}`;
        this.functionName = functionName;
        this.enabled = enabled !== false;
        this.condition = condition;
        this.hitCondition = hitCondition;
        this.logMessage = logMessage;
    }
}

class DebugAdapterExecutable {
    constructor(command, args = [], options = undefined) {
        this.command = command;
        this.args = Array.isArray(args) ? [...args] : [];
        this.options = options;
    }
}

class DebugAdapterServer {
    constructor(port, host = undefined) {
        this.port = port;
        this.host = host;
    }
}

class McpStdioServerDefinition {
    constructor(label, command, args = [], env = {}, version = undefined) {
        this.label = label;
        this.command = command;
        this.args = Array.isArray(args) ? [...args] : [];
        this.env = env || {};
        this.version = version;
    }
}

const ConfigurationTarget = Object.freeze({ Global: 1, Workspace: 2, WorkspaceFolder: 3 });
const ProgressLocation = Object.freeze({ SourceControl: 1, Window: 10, Notification: 15 });
const QuickPickItemKind = Object.freeze({ Separator: -1, Default: 0 });
const ViewColumn = Object.freeze({ Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 });
const TextEditorSelectionChangeKind = Object.freeze({ Keyboard: 1, Mouse: 2, Command: 3 });
const FileType = Object.freeze({ Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 });

const IGNORED_SEARCH_DIRS = new Set([".git", "node_modules", ".gradle", ".vscode-test", "coverage", ".cache"]);

function readPackageDefaults(extensionPath) {
    const defaults = new Map();
    if (!extensionPath) return defaults;
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(extensionPath, "package.json"), "utf8"));
        const sections = pkg?.contributes?.configuration;
        const list = Array.isArray(sections) ? sections : sections ? [sections] : [];
        for (const section of list) {
            for (const [key, spec] of Object.entries(section?.properties || {})) {
                if (spec && Object.prototype.hasOwnProperty.call(spec, "default")) {
                    defaults.set(key, structuredClone(spec.default));
                }
            }
        }
    } catch {
        // Keep empty defaults if package.json cannot be read.
    }
    return defaults;
}

function expandGlobBraces(glob) {
    const raw = String(glob || "").replace(/\\/g, "/");
    const open = raw.indexOf("{");
    if (open < 0) return [raw];
    let depth = 0;
    let close = -1;
    const parts = [];
    let partStart = open + 1;
    for (let i = open; i < raw.length; i++) {
        if (raw[i] === "{") depth++;
        else if (raw[i] === "}") {
            depth--;
            if (depth === 0) {
                parts.push(raw.slice(partStart, i));
                close = i;
                break;
            }
        } else if (raw[i] === "," && depth === 1) {
            parts.push(raw.slice(partStart, i));
            partStart = i + 1;
        }
    }
    if (close < 0) return [raw];
    const prefix = raw.slice(0, open);
    const suffix = raw.slice(close + 1);
    const expanded = [];
    for (const part of parts) {
        for (const item of expandGlobBraces(prefix + part + suffix)) {
            expanded.push(item);
        }
    }
    return expanded;
}

function singleGlobToSource(glob) {
    const raw = String(glob || "").replace(/\\/g, "/");
    let pattern = "";
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === "*") {
            if (raw[i + 1] === "*") {
                if (raw[i + 2] === "/") {
                    pattern += "(?:.*/)?";
                    i += 2;
                } else {
                    pattern += ".*";
                    i += 1;
                }
            } else {
                pattern += "[^/]*";
            }
        } else if (ch === "?") {
            pattern += "[^/]";
        } else if (/[.+^$|()[\]\\{}]/.test(ch)) {
            pattern += "\\" + ch;
        } else {
            pattern += ch;
        }
    }
    return pattern;
}

function globToRegExp(glob) {
    const variants = expandGlobBraces(glob).map((item) => singleGlobToSource(item));
    return new RegExp(`^(?:${variants.join("|")})$`, process.platform === "win32" ? "i" : "");
}

function normalizePathForCompare(target) {
    const resolved = path.resolve(target).replace(/\\/g, "/");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideDir(target, root) {
    const t = normalizePathForCompare(target);
    const r = normalizePathForCompare(root).replace(/\/$/, "");
    return t === r || t.startsWith(r + "/");
}

function parseGlobBase(include) {
    if (include instanceof RelativePattern) {
        return { rootDir: include.baseUri.fsPath, pattern: include.pattern };
    }
    return { rootDir: null, pattern: String(include || "") };
}

async function scanFilesRecursive(dir, rootDir, includeRe, excludeRe, maxResults, out) {
    if (out.length >= maxResults) return;
    let entries;
    try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (out.length >= maxResults) return;
        const full = path.join(dir, entry.name);
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        if (entry.isDirectory()) {
            if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;
            if (excludeRe && excludeRe.test(rel + "/")) continue;
            await scanFilesRecursive(full, rootDir, includeRe, excludeRe, maxResults, out);
        } else if (entry.isFile()) {
            if (excludeRe && excludeRe.test(rel)) continue;
            if (includeRe.test(rel)) out.push(Uri.file(full));
        }
    }
}

function createMemoryDebugFallback() {
    const started = new EventEmitter();
    const terminated = new EventEmitter();
    let breakpoints = [];
    return {
        activeDebugSession: undefined,
        get breakpoints() {
            return [...breakpoints];
        },
        onDidStartDebugSession: started.event,
        onDidTerminateDebugSession: terminated.event,
        registerDebugConfigurationProvider: () => new Disposable(),
        registerDebugAdapterDescriptorFactory: () => new Disposable(),
        registerDebugAdapterTrackerFactory: () => new Disposable(),
        startDebugging: async () => false,
        stopDebugging: async () => false,
        addBreakpoints(items) {
            breakpoints.push(...(items || []));
        },
        removeBreakpoints(items) {
            const removeSet = new Set(items || []);
            breakpoints = breakpoints.filter((item) => !removeSet.has(item));
        },
        dispose() {
            started.dispose();
            terminated.dispose();
        }
    };
}

function createFallbackWebview(viewId, rpc) {
    const received = new EventEmitter();
    let html = "";
    return {
        options: {},
        cspSource: "http://127.0.0.1",
        get html() {
            return html;
        },
        set html(value) {
            html = String(value || "");
        },
        asWebviewUri: (uri) => uri,
        postMessage: async (message) => {
            if (rpc) rpc.notify("ui.webviewPostFallback", { viewId, message });
            return true;
        },
        onDidReceiveMessage: received.event,
        _dispose() {
            received.dispose();
        }
    };
}

function createQuickPickObject(windowApi) {
    const accepted = new EventEmitter();
    const hidden = new EventEmitter();
    const changed = new EventEmitter();
    const selectionChanged = new EventEmitter();
    const buttonTriggered = new EventEmitter();
    let open = false;
    let disposed = false;
    const qp = {
        items: [],
        selectedItems: [],
        activeItems: [],
        value: "",
        placeholder: "",
        title: "",
        step: undefined,
        totalSteps: undefined,
        enabled: true,
        busy: false,
        ignoreFocusOut: false,
        canSelectMany: false,
        matchOnDescription: false,
        matchOnDetail: false,
        buttons: [],
        onDidAccept: accepted.event,
        onDidHide: hidden.event,
        onDidChangeValue: changed.event,
        onDidChangeSelection: selectionChanged.event,
        onDidTriggerButton: buttonTriggered.event,
        show() {
            if (open || disposed) return;
            open = true;
            (async () => {
                try {
                    while (open && !disposed) {
                        const picked = await windowApi.showQuickPick(qp.items, {
                            title: qp.title,
                            placeHolder: qp.placeholder,
                            canPickMany: qp.canSelectMany,
                            matchOnDescription: qp.matchOnDescription,
                            matchOnDetail: qp.matchOnDetail,
                            activeItem: qp.activeItems[0]
                        });
                        if (!open || disposed) break;
                        if (picked === undefined) {
                            open = false;
                            hidden.fire();
                            break;
                        }
                        qp.selectedItems = Array.isArray(picked) ? picked : [picked];
                        qp.activeItems = qp.selectedItems;
                        selectionChanged.fire(qp.selectedItems);
                        accepted.fire();
                    }
                } catch {
                    if (open && !disposed) {
                        open = false;
                        hidden.fire();
                    }
                }
            })();
        },
        hide() {
            if (!open) return;
            open = false;
            hidden.fire();
        },
        dispose() {
            open = false;
            disposed = true;
            accepted.dispose();
            hidden.dispose();
            changed.dispose();
            selectionChanged.dispose();
            buttonTriggered.dispose();
        }
    };
    return qp;
}

/**
 * Creates a full VS Code API shim backed by local Node primitives and optional RPC / Webview / Debug bridges.
 */
function createVscodeShim(options = {}) {
    const extensionPath = options.extensionPath || path.resolve(__dirname, "..", "..");
    const defaults = readPackageDefaults(extensionPath);
    const globalConfigStore = options.globalConfigStore || null;
    const workspaceConfigStore = options.workspaceConfigStore || null;
    const globalConfig = new Map();
    const workspaceConfig = new Map();
    const workspaceFolderConfig = new Map();
    if (options.configValues && typeof options.configValues === "object") {
        for (const [key, value] of Object.entries(options.configValues)) {
            workspaceConfig.set(key, structuredClone(value));
        }
    }

    const rpc = options.rpc || null;
    const cancellations = new Map();
    const unregisterCancel = rpc?.onNotification?.("ui.cancelProgress", (params) => {
        cancellations.get(params?.id)?.();
    });
    const webviewHost = options.webviewHost || null;
    const debugBridge = options.debugBridge || createMemoryDebugFallback();
    let workspaceFolders = (options.workspaceFolders || []).map((folder, index) => {
        if (typeof folder === "string") {
            const uri = Uri.file(folder);
            return { uri, name: path.basename(folder) || `workspace-${index}`, index };
        }
        const uri = folder.uri instanceof Uri ? folder.uri : Uri.file(folder.uri?.fsPath || "");
        return { uri, name: folder.name || path.basename(uri.fsPath), index: folder.index ?? index };
    });
    let isTrusted = options.isTrusted === true;
    let clipboardText = "";

    const onDidChangeConfig = new EventEmitter();
    const onDidChangeFolders = new EventEmitter();
    const onDidGrantTrust = new EventEmitter();
    const onDidChangeActiveEditor = new EventEmitter();
    const onDidChangeSelection = new EventEmitter();
    const onDidChangeWindowState = new EventEmitter();

    const registeredCommands = new Map();
    const webviewViewProviders = new Map();
    const webviewPanelSerializers = new Map();
    const resolvedViews = new Map();
    const openTabs = [];

    function fireConfigChange(changedFullKeys) {
        const keyList = [...new Set(changedFullKeys)];
        onDidChangeConfig.fire({
            affectsConfiguration(section) {
                return keyList.some((k) => k === section || k.startsWith(section + ".") || section.startsWith(k + "."));
            }
        });
    }

    function readFolderConfigValue(fullKey) {
        if (workspaceFolderConfig.has(fullKey)) return structuredClone(workspaceFolderConfig.get(fullKey));
        return undefined;
    }

    function readWorkspaceConfigValue(fullKey) {
        if (workspaceConfig.has(fullKey)) return structuredClone(workspaceConfig.get(fullKey));
        return workspaceConfigStore ? workspaceConfigStore.get(fullKey) : undefined;
    }

    function readGlobalConfigValue(fullKey) {
        if (globalConfig.has(fullKey)) return structuredClone(globalConfig.get(fullKey));
        return globalConfigStore ? globalConfigStore.get(fullKey) : undefined;
    }

    function readConfigValue(fullKey) {
        const folderValue = readFolderConfigValue(fullKey);
        if (folderValue !== undefined) return folderValue;
        const wsValue = readWorkspaceConfigValue(fullKey);
        if (wsValue !== undefined) return wsValue;
        const globalValue = readGlobalConfigValue(fullKey);
        if (globalValue !== undefined) return globalValue;
        if (defaults.has(fullKey)) return structuredClone(defaults.get(fullKey));
        return undefined;
    }

    const workspace = {
        get workspaceFolders() {
            return workspaceFolders.length ? workspaceFolders : undefined;
        },
        get isTrusted() {
            return isTrusted;
        },
        onDidChangeConfiguration: onDidChangeConfig.event,
        onDidChangeWorkspaceFolders: onDidChangeFolders.event,
        onDidGrantWorkspaceTrust: onDidGrantTrust.event,
        getWorkspaceFolder(uri) {
            const fsPath = uri?.fsPath || (typeof uri === "string" ? uri : "");
            if (!fsPath) return undefined;
            // Nested projects belong to the most specific folder, as in VS Code and MCP root matching.
            return workspaceFolders
                .filter((folder) => isInsideDir(fsPath, folder.uri.fsPath))
                .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];
        },
        getConfiguration(section = "", _resource = undefined) {
            const prefix = section ? `${section}.` : "";
            return {
                get(key, fallback) {
                    const value = readConfigValue(prefix + key);
                    return value !== undefined ? value : fallback;
                },
                has(key) {
                    return readConfigValue(prefix + key) !== undefined;
                },
                inspect(key) {
                    const fullKey = prefix + key;
                    return {
                        key: fullKey,
                        defaultValue: defaults.has(fullKey) ? structuredClone(defaults.get(fullKey)) : undefined,
                        globalValue: readGlobalConfigValue(fullKey),
                        workspaceValue: readWorkspaceConfigValue(fullKey),
                        workspaceFolderValue: readFolderConfigValue(fullKey)
                    };
                },
                async updatePreference(key, value) {
                    const fullKey = prefix + key;
                    if (readFolderConfigValue(fullKey) !== undefined) {
                        await this.update(key, value, ConfigurationTarget.WorkspaceFolder);
                    } else if (readWorkspaceConfigValue(fullKey) !== undefined) {
                        await this.update(key, value, ConfigurationTarget.Workspace);
                    } else if (readGlobalConfigValue(fullKey) !== undefined) {
                        await this.update(key, value, ConfigurationTarget.Global);
                    }
                },
                async updateGlobalValue(key, transform) {
                    const fullKey = prefix + key;
                    let value;
                    if (globalConfigStore) {
                        let changed = false;
                        await globalConfigStore.modify(fullKey, (current) => {
                            value = transform(current);
                            changed = !Object.is(value, current);
                            return value;
                        });
                        if (!changed) return false;
                        globalConfig.delete(fullKey);
                    } else {
                        const current = readGlobalConfigValue(fullKey);
                        value = transform(current);
                        if (Object.is(value, current)) return false;
                        await this.update(key, value, ConfigurationTarget.Global);
                        return true;
                    }
                    rpc?.notify("settings.updated", { key: fullKey, value: value ?? null, scope: "global" });
                    fireConfigChange([fullKey]);
                    return true;
                },
                async update(key, value, target = ConfigurationTarget.Workspace) {
                    const fullKey = prefix + key;
                    if (target === ConfigurationTarget.WorkspaceFolder) {
                        if (value === undefined) workspaceFolderConfig.delete(fullKey);
                        else workspaceFolderConfig.set(fullKey, structuredClone(value));
                        if (rpc) {
                            rpc.notify("settings.updated", {
                                key: fullKey,
                                value: value === undefined ? null : value,
                                scope: "workspace"
                            });
                        }
                        fireConfigChange([fullKey]);
                        return;
                    }
                    const isGlobal = target === ConfigurationTarget.Global;
                    const map = isGlobal ? globalConfig : workspaceConfig;
                    const store = isGlobal ? globalConfigStore : workspaceConfigStore;
                    if (store) {
                        await store.update(fullKey, value);
                        map.delete(fullKey);
                    } else if (value === undefined) map.delete(fullKey);
                    else map.set(fullKey, structuredClone(value));
                    if (rpc) {
                        rpc.notify("settings.updated", {
                            key: fullKey,
                            value: value === undefined ? null : value,
                            scope: isGlobal ? "global" : "workspace"
                        });
                    }
                    fireConfigChange([fullKey]);
                }
            };
        },
        createFileSystemWatcher(globPattern) {
            const { rootDir, pattern } = parseGlobBase(globPattern);
            const onCreate = new EventEmitter();
            const onChange = new EventEmitter();
            const onDelete = new EventEmitter();
            const watchers = [];
            const dirs = rootDir ? [rootDir] : workspaceFolders.map((folder) => folder.uri.fsPath);
            const matcher = globToRegExp(pattern);
            for (const dir of dirs) {
                try {
                    const onWatchEvent = (eventType, fileName) => {
                        if (!fileName) return;
                        const rel = String(fileName).replace(/\\/g, "/");
                        if (!matcher.test(rel) && !matcher.test(path.posix.basename(rel))) return;
                        const fullPath = path.join(dir, fileName);
                        const uri = Uri.file(fullPath);
                        if (eventType === "rename") {
                            if (fs.existsSync(fullPath)) onCreate.fire(uri);
                            else onDelete.fire(uri);
                        } else {
                            onChange.fire(uri);
                        }
                    };
                    let watcher;
                    try {
                        watcher = fs.watch(dir, { recursive: true }, onWatchEvent);
                    } catch (err) {
                        if (err?.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") {
                            watcher = fs.watch(dir, { recursive: false }, onWatchEvent);
                        } else throw err;
                    }
                    watcher.on("error", () => {});
                    watchers.push(watcher);
                } catch {
                    // Watching optional/non-existent dirs fails quietly.
                }
            }
            return {
                onDidCreate: onCreate.event,
                onDidChange: onChange.event,
                onDidDelete: onDelete.event,
                dispose() {
                    for (const watcher of watchers) {
                        try {
                            watcher.close();
                        } catch {
                            /* already closed */
                        }
                    }
                    onCreate.dispose();
                    onChange.dispose();
                    onDelete.dispose();
                }
            };
        },
        async findFiles(include, exclude = null, maxResults = 500) {
            const { rootDir, pattern } = parseGlobBase(include);
            const includeRe = globToRegExp(pattern);
            const excludeRe = exclude ? globToRegExp(typeof exclude === "string" ? exclude : exclude.pattern) : null;
            const roots = rootDir ? [rootDir] : workspaceFolders.map((folder) => folder.uri.fsPath);
            const results = [];
            for (const dir of roots) {
                await scanFilesRecursive(dir, dir, includeRe, excludeRe, maxResults, results);
                if (results.length >= maxResults) break;
            }
            return results;
        },
        async openTextDocument(target) {
            const uri = target instanceof Uri ? target : typeof target === "string" ? Uri.file(target) : target;
            const text = await fsp.readFile(uri.fsPath, "utf8");
            return {
                uri,
                fileName: uri.fsPath,
                getText: () => text,
                isDirty: false,
                save: async () => true
            };
        },
        async saveAll(includeUntitled = false) {
            return !!rpc && (await rpc.request("ui.saveAll", { includeUntitled })) === true;
        },
        async saveWorkspaceDocuments(root, { skipUntitled = false } = {}) {
            if (!rpc || !isTrusted || !root) return false;
            return rpc.request("ui.saveWorkspaceDocuments", { root, skipUntitled });
        },
        async buildBeforeFlash(elfPath, buildOptions = {}) {
            if (!isTrusted || !rpc)
                throw Object.assign(new Error("A trusted CLion project is required"), { code: "WORKSPACE_UNTRUSTED" });
            return require("./cmake-build").buildBeforeFlash(
                rpc,
                workspaceFolders[0]?.uri.fsPath,
                elfPath,
                buildOptions
            );
        },
        fs: {
            async readFile(uri) {
                return new Uint8Array(await fsp.readFile(uri.fsPath));
            },
            async writeFile(uri, content) {
                await fsp.mkdir(path.dirname(uri.fsPath), { recursive: true });
                await fsp.writeFile(uri.fsPath, content);
            },
            async stat(uri) {
                const stat = await fsp.stat(uri.fsPath);
                return {
                    type: stat.isDirectory()
                        ? FileType.Directory
                        : stat.isFile()
                          ? FileType.File
                          : stat.isSymbolicLink()
                            ? FileType.SymbolicLink
                            : FileType.Unknown,
                    ctime: stat.ctimeMs,
                    mtime: stat.mtimeMs,
                    size: stat.size
                };
            },
            async createDirectory(uri) {
                await fsp.mkdir(uri.fsPath, { recursive: true });
            },
            async delete(uri, opts = {}) {
                await fsp.rm(uri.fsPath, { recursive: opts.recursive === true, force: true });
            },
            async readDirectory(uri) {
                const entries = await fsp.readdir(uri.fsPath, { withFileTypes: true });
                return entries.map((entry) => [
                    entry.name,
                    entry.isDirectory()
                        ? FileType.Directory
                        : entry.isFile()
                          ? FileType.File
                          : entry.isSymbolicLink()
                            ? FileType.SymbolicLink
                            : FileType.Unknown
                ]);
            }
        }
    };

    async function showMessage(level, message, ...rest) {
        let modal = false;
        let detail = "";
        let items = [];
        if (rest[0] && typeof rest[0] === "object" && !("title" in rest[0])) {
            modal = rest[0].modal === true;
            detail = String(rest[0].detail || "");
            items = rest.slice(1);
        } else {
            items = rest;
        }
        const labels = items.map((item) => (typeof item === "string" ? item : item?.title || String(item)));
        if (!rpc) return undefined;
        try {
            const picked = await rpc.request(
                "ui.showMessage",
                {
                    level,
                    message: String(message || ""),
                    detail,
                    modal,
                    items: labels
                },
                0
            );
            if (picked === null || picked === undefined) return undefined;
            const index = labels.indexOf(picked);
            return index >= 0 ? items[index] : picked;
        } catch {
            return undefined;
        }
    }

    const window = {
        onDidChangeActiveTextEditor: onDidChangeActiveEditor.event,
        onDidChangeTextEditorSelection: onDidChangeSelection.event,
        onDidChangeWindowState: onDidChangeWindowState.event,
        tabGroups: { all: [] },
        registerWebviewViewProvider(viewId, provider, viewOptions) {
            webviewViewProviders.set(viewId, { provider, options: viewOptions });
            if (webviewHost?.registerViewProvider) webviewHost.registerViewProvider(viewId, provider, viewOptions);
            return new Disposable(() => webviewViewProviders.delete(viewId));
        },
        registerWebviewPanelSerializer(viewType, serializer) {
            webviewPanelSerializers.set(viewType, serializer);
            return new Disposable(() => webviewPanelSerializers.delete(viewType));
        },
        createWebviewPanel(viewType, title, showOptions, panelOptions) {
            if (webviewHost?.createPanel) return webviewHost.createPanel(viewType, title, showOptions, panelOptions);
            const onDispose = new EventEmitter();
            const onViewState = new EventEmitter();
            const webview = createFallbackWebview(viewType, rpc);
            const panel = {
                viewType,
                title,
                webview,
                active: true,
                visible: true,
                onDidDispose: onDispose.event,
                onDidChangeViewState: onViewState.event,
                reveal() {
                    if (rpc) rpc.notify("ui.revealView", { viewId: viewType });
                },
                dispose() {
                    onDispose.fire();
                    webview._dispose();
                    onDispose.dispose();
                    onViewState.dispose();
                }
            };
            openTabs.push(panel);
            return panel;
        },
        showInformationMessage: (msg, ...rest) => showMessage("info", msg, ...rest),
        showWarningMessage: (msg, ...rest) => showMessage("warning", msg, ...rest),
        showErrorMessage: (msg, ...rest) => showMessage("error", msg, ...rest),
        async showInputBox(inputOptions = {}) {
            if (!rpc) return undefined;
            const password = inputOptions.password === true;
            let value = password ? "" : inputOptions.value || "";
            let validation = "";
            for (;;) {
                try {
                    value = await rpc.request(
                        "ui.showInputBox",
                        {
                            title: inputOptions.title || "",
                            prompt: inputOptions.prompt || "",
                            placeHolder: inputOptions.placeHolder || "",
                            value,
                            password,
                            validation
                        },
                        0
                    );
                } catch {
                    return undefined;
                }
                if (typeof value !== "string") return undefined;
                const error = await inputOptions.validateInput?.(value);
                validation = typeof error === "string" ? error : error?.message || "";
                if (!validation) return value;
                if (password) value = "";
            }
        },
        async showQuickPick(itemsOrPromise, pickOptions = {}) {
            if (!rpc) return undefined;
            const rawItems = await itemsOrPromise;
            const items = (Array.isArray(rawItems) ? rawItems : []).filter(
                (item) => !(item && item.kind === QuickPickItemKind.Separator)
            );
            const serialized = items.map((item, index) =>
                typeof item === "string"
                    ? { index, label: item, description: "", detail: "" }
                    : {
                          index,
                          label: String(item?.label || ""),
                          description: String(item?.description || ""),
                          detail: String(item?.detail || ""),
                          picked: item?.picked === true,
                          alwaysShow: item?.alwaysShow === true
                      }
            );
            try {
                const result = await rpc.request(
                    "ui.showQuickPick",
                    {
                        title: pickOptions.title || "",
                        placeHolder: pickOptions.placeHolder || "",
                        canPickMany: pickOptions.canPickMany === true,
                        activeIndex: items.indexOf(pickOptions.activeItem),
                        items: serialized
                    },
                    0
                );
                if (result === null || result === undefined) return undefined;
                if (pickOptions.canPickMany) {
                    const indices = Array.isArray(result) ? result : [];
                    return indices.map((idx) => items[idx]).filter((item) => item !== undefined);
                }
                return typeof result === "number" ? items[result] : undefined;
            } catch {
                return undefined;
            }
        },
        createQuickPick: () => createQuickPickObject(window),
        async showOpenDialog(dialogOptions = {}) {
            if (!rpc) return undefined;
            try {
                const paths = await rpc.request(
                    "ui.showOpenDialog",
                    {
                        title: dialogOptions.title || "",
                        openLabel: dialogOptions.openLabel || "",
                        canSelectFiles: dialogOptions.canSelectFiles !== false,
                        canSelectFolders: dialogOptions.canSelectFolders === true,
                        canSelectMany: dialogOptions.canSelectMany === true,
                        defaultUri: dialogOptions.defaultUri?.fsPath || "",
                        filters: dialogOptions.filters || {}
                    },
                    0
                );
                if (!Array.isArray(paths) || !paths.length) return undefined;
                return paths.map((p) => Uri.file(p));
            } catch {
                return undefined;
            }
        },
        async showSaveDialog(dialogOptions = {}) {
            if (!rpc) return undefined;
            try {
                const filePath = await rpc.request(
                    "ui.showSaveDialog",
                    {
                        title: dialogOptions.title || "",
                        saveLabel: dialogOptions.saveLabel || "",
                        defaultUri: dialogOptions.defaultUri?.fsPath || "",
                        filters: dialogOptions.filters || {}
                    },
                    0
                );
                return typeof filePath === "string" && filePath ? Uri.file(filePath) : undefined;
            } catch {
                return undefined;
            }
        },
        async showTextDocument(docOrUri, docOptions = {}) {
            const uri = docOrUri?.uri || docOrUri;
            if (rpc && uri?.fsPath) {
                const start = docOptions.selection?.start;
                await rpc
                    .request("ui.openTextDocument", {
                        path: uri.fsPath,
                        line: start ? start.line : 0,
                        character: start ? start.character : 0
                    })
                    .catch(() => {});
            }
            return { document: docOrUri };
        },
        async withProgress(progressOptions, task) {
            const id = require("node:crypto").randomUUID();
            const cancellable = progressOptions?.cancellable === true;
            const cancelled = new EventEmitter();
            const token = { isCancellationRequested: false, onCancellationRequested: cancelled.event };
            if (cancellable) {
                cancellations.set(id, () => {
                    if (token.isCancellationRequested) return;
                    token.isCancellationRequested = true;
                    cancelled.fire();
                });
            }
            const progress = {
                report(value) {
                    rpc?.notify("ui.progressReport", { id, message: value?.message, increment: value?.increment });
                }
            };
            try {
                rpc?.notify("ui.progressStart", { id, title: progressOptions?.title || "", cancellable });
                return await task(progress, token);
            } finally {
                cancellations.delete(id);
                cancelled.dispose();
                rpc?.notify("ui.progressEnd", { id });
            }
        },
        createOutputChannel(name) {
            return {
                name,
                append(text) {
                    if (rpc) rpc.notify("ui.outputAppend", { channel: name, text: String(text || "") });
                },
                appendLine(text) {
                    if (rpc) rpc.notify("ui.outputAppend", { channel: name, text: String(text || "") + "\n" });
                },
                clear() {
                    if (rpc) rpc.notify("ui.outputClear", { channel: name });
                },
                show(preserveFocus = false) {
                    rpc?.notify("ui.outputShow", { channel: name, preserveFocus: !!preserveFocus });
                },
                hide() {},
                dispose() {}
            };
        },
        createTerminal(terminalOptions = {}) {
            const name = terminalOptions.name || "EmberProbe";
            const pty = terminalOptions.pty;
            const writeSub = pty?.onDidWrite?.((data) => {
                if (rpc) rpc.notify("ui.outputAppend", { channel: name, text: String(data || "") });
            });
            pty?.open?.();
            let disposed = false;
            return {
                name,
                exitStatus: undefined,
                sendText(text, addNewLine = true) {
                    pty?.handleInput?.(text + (addNewLine ? "\r" : ""));
                },
                show(preserveFocus = false) {
                    rpc?.notify("ui.outputShow", { channel: name, preserveFocus: !!preserveFocus });
                },
                hide() {},
                dispose() {
                    if (disposed) return;
                    disposed = true;
                    writeSub?.dispose?.();
                    pty?.close?.();
                }
            };
        }
    };

    const commands = {
        registerCommand(id, handler) {
            registeredCommands.set(id, handler);
            return new Disposable(() => {
                if (registeredCommands.get(id) === handler) registeredCommands.delete(id);
            });
        },
        async executeCommand(id, ...args) {
            const local = registeredCommands.get(id);
            if (local) return local(...args);
            if (id.startsWith("workbench.view.extension.") && rpc) {
                rpc.notify("ui.revealView", { viewId: id.slice("workbench.view.extension.".length) });
                return undefined;
            }
            if (id === "setContext" && rpc) {
                rpc.notify("ui.setContext", { key: args[0], value: args[1] });
                return undefined;
            }
            if (rpc) {
                try {
                    return await rpc.request("ui.executeCommand", { command: id, args });
                } catch {
                    return undefined;
                }
            }
            return undefined;
        },
        async getCommands() {
            return [...registeredCommands.keys()];
        }
    };

    const extensions = {
        getExtension() {
            return undefined;
        }
    };

    const env = {
        language: options.language || "en",
        appName: options.appName || "CLion",
        uriScheme: "clion",
        clipboard: {
            async readText() {
                if (rpc) {
                    try {
                        const value = await rpc.request("ui.clipboardRead");
                        if (typeof value === "string") return value;
                    } catch {
                        // Fall back to in-memory clipboard.
                    }
                }
                return clipboardText;
            },
            async writeText(value) {
                clipboardText = String(value ?? "");
                if (rpc) {
                    await rpc.request("ui.clipboardWrite", { text: clipboardText }).catch(() => {});
                }
            }
        },
        async openExternal(uri) {
            const url = uri?.toString?.() || String(uri || "");
            if (rpc && url) {
                await rpc.request("ui.openExternal", { url }).catch(() => {});
                return true;
            }
            return false;
        }
    };

    const vscode = {
        Uri,
        Position,
        Range,
        Location,
        RelativePattern,
        EventEmitter,
        Disposable,
        SourceBreakpoint,
        FunctionBreakpoint,
        DebugAdapterExecutable,
        DebugAdapterServer,
        McpStdioServerDefinition,
        ConfigurationTarget,
        ProgressLocation,
        QuickPickItemKind,
        ViewColumn,
        TextEditorSelectionChangeKind,
        FileType,
        workspace,
        window,
        commands,
        extensions,
        debug: debugBridge,
        env,
        __clion: {
            getRegisteredCommands: () => [...registeredCommands.keys()],
            getWebviewViewProviders: () => webviewViewProviders,
            getWebviewPanelSerializers: () => webviewPanelSerializers,
            getResolvedViews: () => resolvedViews,
            applyConfigChanges(values, scope = "workspace") {
                const isGlobal = scope === "global";
                const map = isGlobal ? globalConfig : workspaceConfig;
                const store = isGlobal ? globalConfigStore : workspaceConfigStore;
                const changed = [];
                for (const [key, value] of Object.entries(values || {})) {
                    const next = value === undefined || value === null ? undefined : structuredClone(value);
                    if (store) {
                        map.delete(key);
                        void store.update(key, next).catch(() => {});
                    } else if (next === undefined) map.delete(key);
                    else map.set(key, next);
                    changed.push(key);
                }
                if (changed.length) fireConfigChange(changed);
            },
            setTrusted(trusted) {
                const next = trusted === true;
                if (next && !isTrusted) {
                    isTrusted = true;
                    onDidGrantTrust.fire();
                } else {
                    isTrusted = next;
                }
            },
            setWorkspaceFolders(folders) {
                const previous = workspaceFolders;
                workspaceFolders = (folders || []).map((folder, index) => {
                    const uri = typeof folder === "string" ? Uri.file(folder) : folder.uri;
                    return { uri, name: path.basename(uri.fsPath), index };
                });
                onDidChangeFolders.fire({ added: workspaceFolders, removed: previous });
            },
            dispose() {
                unregisterCancel?.();
                cancellations.clear();
                onDidChangeConfig.dispose();
                onDidChangeFolders.dispose();
                onDidGrantTrust.dispose();
                onDidChangeActiveEditor.dispose();
                onDidChangeSelection.dispose();
                onDidChangeWindowState.dispose();
                for (const tab of [...openTabs]) tab.dispose?.();
                return debugBridge.dispose?.();
            }
        }
    };

    return vscode;
}

function createExtensionContext({ extensionPath, storageDir, globalStorageDir, workspaceStateFile, globalStateFile }) {
    const resolvedExtensionPath = path.resolve(extensionPath);
    const resolvedStorage = path.resolve(storageDir);
    const resolvedGlobalStorage = path.resolve(globalStorageDir || resolvedStorage);
    fs.mkdirSync(resolvedStorage, { recursive: true });
    fs.mkdirSync(resolvedGlobalStorage, { recursive: true });
    let pkg = { version: "0.0.0" };
    try {
        pkg = JSON.parse(fs.readFileSync(path.join(resolvedExtensionPath, "package.json"), "utf8"));
    } catch {
        // Use fallback package info.
    }
    const extensionId = pkg.publisher && pkg.name ? `${pkg.publisher}.${pkg.name}` : pkg.name || "emberprobe";
    const storagePath = path.join(resolvedStorage, "workspace-storage");
    return {
        asAbsolutePath: (relativePath) => path.join(resolvedExtensionPath, String(relativePath || "")),
        extensionPath: resolvedExtensionPath,
        extensionUri: Uri.file(resolvedExtensionPath),
        globalStorageUri: Uri.file(resolvedGlobalStorage),
        globalStoragePath: resolvedGlobalStorage,
        storageUri: Uri.file(storagePath),
        storagePath,
        logUri: Uri.file(path.join(resolvedStorage, "logs")),
        extensionMode: 1,
        workspaceState: new FileMemento(workspaceStateFile || path.join(resolvedStorage, "workspaceState.json")),
        globalState: new FileMemento(globalStateFile || path.join(resolvedGlobalStorage, "globalState.json"), true),
        extension: {
            id: extensionId,
            extensionPath: resolvedExtensionPath,
            extensionUri: Uri.file(resolvedExtensionPath),
            packageJSON: pkg
        },
        subscriptions: []
    };
}

let activeHook = null;

function installVscodeHook(vscodeInstance) {
    if (activeHook) activeHook();
    const originalLoad = Module._load;
    const hookedLoad = function (request, parent, isMain) {
        if (request === "vscode") return vscodeInstance;
        return originalLoad.call(this, request, parent, isMain);
    };
    Module._load = hookedLoad;
    const uninstall = () => {
        if (Module._load === hookedLoad) Module._load = originalLoad;
        if (activeHook === uninstall) activeHook = null;
    };
    activeHook = uninstall;
    return uninstall;
}

module.exports = {
    createVscodeShim,
    createExtensionContext,
    installVscodeHook,
    Uri,
    EventEmitter,
    Disposable,
    Position,
    Range,
    Location,
    RelativePattern,
    SourceBreakpoint,
    FunctionBreakpoint,
    DebugAdapterExecutable,
    DebugAdapterServer
};
