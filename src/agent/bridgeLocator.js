"use strict";
// Locates the Agent Bridge instance registered in extension storage by instance ID or workspace folder.
const fs = require("fs");
const os = require("os");
const path = require("path");
const registryProviders = require("../../bridgeHosts");
const { leavesDirectory } = require("../fileIdentity");

// The Bridge declares protocol / minClientProtocol; the client declares its own protocol and the lowest Bridge protocol
// it accepts.
const BRIDGE_PROTOCOL = 3;
const MIN_CLIENT_PROTOCOL = 3;
const CLIENT_PROTOCOL = 3;
const MIN_BRIDGE_PROTOCOL = 3;
const EXTENSION_IDS = ["bakesheep.emberprobe", "BakeSheep.emberprobe"];
const REGISTRY_DIR = "agent-bridges";
const MAX_ENTRY_BYTES = 64 * 1024;

function bridgeError(code, message, details) {
    return Object.assign(new Error(message), { code, details });
}

function canonicalPath(value) {
    let resolved = path.resolve(String(value));
    try {
        resolved = fs.realpathSync.native(resolved);
    } catch {
        /* Paths that do not exist are compared literally */
    }
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// True for root itself or any ancestor; both should already be canonicalPath results.
function isWithin(root, target) {
    const relative = path.relative(root, target);
    return relative === "" || !leavesDirectory(relative);
}

function isAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === "EPERM";
    }
}

// EMBERPROBE_WORKSPACE takes precedence over the process working directory.
function resolveTarget(workspace, env = process.env) {
    const cwd = path.resolve(process.cwd());
    const explicit = workspace ? path.resolve(workspace) : "";
    if (explicit && explicit !== cwd) return explicit;
    return env.EMBERPROBE_WORKSPACE ? path.resolve(env.EMBERPROBE_WORKSPACE) : explicit || cwd;
}

function storageCandidates(userDir) {
    return EXTENSION_IDS.map((id) => path.join(userDir, "User", "globalStorage", id, REGISTRY_DIR));
}

function listDir(dir) {
    try {
        return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return [];
    }
}

// Each host (VS Code, Insiders, Cursor, VSCodium, remote servers, ...) has its own globalStorage. Scan the known
// user-data roots instead of hard-coding host names.
function wellKnownRegistryDirs(env = process.env, platform = process.platform, home = os.homedir()) {
    const bases = [];
    if (platform === "win32") bases.push(env.APPDATA || path.join(home, "AppData", "Roaming"));
    else if (platform === "darwin") bases.push(path.join(home, "Library", "Application Support"));
    else bases.push(env.XDG_CONFIG_HOME || path.join(home, ".config"));
    const dirs = [];
    for (const base of bases)
        for (const entry of listDir(base))
            if (entry.isDirectory()) dirs.push(...storageCandidates(path.join(base, entry.name)));
    for (const entry of listDir(home))
        if (entry.isDirectory() && /^\.[\w.-]+-server(-insiders)?$/.test(entry.name))
            dirs.push(...storageCandidates(path.join(home, entry.name, "data")));
    for (const provider of registryProviders) {
        dirs.push(...provider({ env, platform, home, listDir, registryDir: REGISTRY_DIR }));
    }
    return dirs;
}

// When EMBERPROBE_BRIDGE_REGISTRY (path.delimiter separated) is set, only those directories are searched; tests and
// controlled environments use it for isolation.
function registryDirs(options = {}) {
    const env = options.env || process.env;
    const dirs = [];
    if (env.EMBERPROBE_BRIDGE_REGISTRY)
        dirs.push(...env.EMBERPROBE_BRIDGE_REGISTRY.split(path.delimiter).filter(Boolean));
    else {
        if (options.registryDir) dirs.push(options.registryDir);
        dirs.push(...wellKnownRegistryDirs(env));
    }
    const seen = new Set();
    return dirs.filter((dir) => {
        const key = canonicalPath(dir);
        if (seen.has(key) || !fs.existsSync(dir)) return false;
        seen.add(key);
        return true;
    });
}

function readJson(file) {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_ENTRY_BYTES) throw new Error("Registry entry is not a small file");
    return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readRegistry(dirs) {
    const entries = [];
    for (const dir of dirs) {
        for (const item of listDir(dir)) {
            if (!item.isFile() || !/^[0-9a-f]{32}\.json$/.test(item.name)) continue;
            try {
                const entry = readJson(path.join(dir, item.name));
                if (entry && typeof entry === "object" && entry.instanceId === item.name.slice(0, -5))
                    entries.push({ ...entry, registryFile: path.join(dir, item.name) });
            } catch {
                /* Skip entries that are being replaced atomically or are corrupt */
            }
        }
    }
    return entries;
}

function hasEndpoint(entry) {
    return entry.host === "127.0.0.1" && Number.isInteger(entry.port) && entry.port > 0 && !!entry.token;
}

function checkProtocol(value, file) {
    const protocol = Number.isInteger(value.protocol) ? value.protocol : 1;
    const minClient = Number.isInteger(value.minClientProtocol) ? value.minClientProtocol : 1;
    if (minClient > CLIENT_PROTOCOL || protocol < MIN_BRIDGE_PROTOCOL)
        throw bridgeError("BRIDGE_PROTOCOL_MISMATCH", "EmberProbe Agent Bridge protocol is incompatible", {
            bridgeProtocol: protocol,
            minClientProtocol: minClient,
            clientProtocol: CLIENT_PROTOCOL,
            minBridgeProtocol: MIN_BRIDGE_PROTOCOL,
            extensionVersion: value.extensionVersion || "",
            descriptor: file
        });
}

function summarize(entry) {
    return {
        instanceId: entry.instanceId,
        hostApp: entry.hostApp || "",
        pid: entry.pid,
        startedAt: entry.startedAt || "",
        primaryWorkspace: entry.primaryWorkspace || ""
    };
}

function fromRegistry(entry, source, matchedRoot) {
    if (!hasEndpoint(entry))
        throw bridgeError("BRIDGE_DESCRIPTOR_INVALID", "Invalid EmberProbe Agent Bridge descriptor", {
            descriptor: entry.registryFile
        });
    checkProtocol(entry, entry.registryFile);
    const primary = entry.primaryWorkspace || "";
    const secondaryRoot = !!matchedRoot && !!primary && canonicalPath(matchedRoot) !== canonicalPath(primary);
    return {
        descriptor: {
            protocol: entry.protocol,
            host: entry.host,
            port: entry.port,
            token: entry.token,
            pid: entry.pid,
            workspace: primary
        },
        source,
        registryFile: entry.registryFile,
        instanceId: entry.instanceId,
        hostApp: entry.hostApp || "",
        primaryWorkspace: primary,
        matchedRoot: matchedRoot || primary,
        secondaryRoot,
        hasCubeMx: entry.hasCubeMx === true
    };
}

// Longest-prefix match; only reachable instances compete, and stopped windows are used for diagnostics only.
function matchRegistry(entries, target, exclude) {
    let best = [];
    let bestLength = -1;
    let disabled = null;
    for (const entry of entries) {
        if (exclude.has(entry.instanceId) || !isAlive(entry.pid)) continue;
        const folders = Array.isArray(entry.workspaceFolders) ? entry.workspaceFolders : [];
        let length = -1;
        let matchedRoot = "";
        for (const folder of folders) {
            if (typeof folder !== "string" || !folder) continue;
            const root = canonicalPath(folder);
            if (isWithin(root, target) && root.length > length) {
                length = root.length;
                matchedRoot = folder;
            }
        }
        if (length < 0) continue;
        if (!hasEndpoint(entry)) {
            if (!disabled || length > disabled.length) disabled = { length, entry };
            continue;
        }
        if (length > bestLength) {
            best = [{ entry, matchedRoot }];
            bestLength = length;
        } else if (length === bestLength) best.push({ entry, matchedRoot });
    }
    return { best, disabled: disabled && disabled.length > bestLength ? disabled.entry : null };
}

// Resolve all client roots against one registry snapshot. Never silently pick another
// project for a later step of a single operation (including approval and export).
function availableWorkspaces(options) {
    let entries = readRegistry(registryDirs(options));
    const workspace = options.env.EMBERPROBE_WORKSPACE;
    if (workspace && !options.instance) {
        const { best, disabled } = matchRegistry(entries, canonicalPath(workspace), new Set());
        if (disabled) return [];
        entries = best
            .filter(
                ({ entry, matchedRoot }) =>
                    entry.primaryWorkspace && canonicalPath(matchedRoot) === canonicalPath(entry.primaryWorkspace)
            )
            .map(({ entry }) => entry);
    }
    return entries.filter(
        (e) =>
            hasEndpoint(e) &&
            (e.protocol ?? 1) >= MIN_BRIDGE_PROTOCOL &&
            (e.minClientProtocol ?? 1) <= CLIENT_PROTOCOL &&
            typeof e.primaryWorkspace === "string" &&
            isAlive(e.pid) &&
            e.primaryWorkspace &&
            (!options.instance || options.instance === e.instanceId) &&
            (!options.instance ||
                !workspace ||
                canonicalPath(options.env.EMBERPROBE_WORKSPACE) === canonicalPath(e.primaryWorkspace))
    );
}

// The file was selected from our own registry, never a path supplied by an MCP caller.
function refreshWorkspace(binding) {
    let entry;
    try {
        entry = readJson(binding.registryFile);
    } catch {
        /* removed while switching windows */
    }
    if (
        !entry ||
        !hasEndpoint(entry) ||
        entry.instanceId !== binding.instanceId ||
        entry.token !== binding.descriptor.token ||
        entry.pid !== binding.descriptor.pid ||
        entry.primaryWorkspace !== binding.primaryWorkspace ||
        entry.port !== binding.descriptor.port ||
        !isAlive(entry.pid)
    )
        throw bridgeError("CONTEXT_STALE", "Project closed or restarted. Select it again.");
    return fromRegistry({ ...entry, registryFile: binding.registryFile }, "instance", "");
}

function resolveWorkspace(roots, options = {}) {
    const entries = readRegistry(registryDirs(options));
    const requested = options.instance || options.env?.EMBERPROBE_BRIDGE_INSTANCE;
    if (requested) {
        const located = locate(roots[0], { ...options, entries, instance: requested });
        if (options.explicit && canonicalPath(located.primaryWorkspace) !== canonicalPath(roots[0]))
            throw bridgeError("BRIDGE_AMBIGUOUS", "Explicit workspace and window disagree");
        return located;
    }
    const matches = new Map();
    let lastError;
    for (const root of roots) {
        try {
            const located = locate(root, { ...options, entries });
            if (located.secondaryRoot)
                throw bridgeError("BRIDGE_AMBIGUOUS", "Choose the window's primary project explicitly");
            matches.set(located.instanceId, located);
        } catch (error) {
            if (error.code !== "BRIDGE_UNAVAILABLE" || error.details?.bridgeDisabledFor) throw error;
            lastError = error;
        }
    }
    if (!matches.size) throw lastError;
    if (matches.size > 1) throw bridgeError("BRIDGE_AMBIGUOUS", "Multiple projects match. Choose one explicitly.");
    return matches.values().next().value;
}

function locate(workspace, options = {}) {
    const env = options.env || process.env;
    const exclude = options.exclude || new Set();
    const requested = resolveTarget(workspace, env);
    const target = canonicalPath(requested);
    const entries = options.entries || readRegistry(registryDirs({ env, registryDir: options.registryDir }));
    const instance = options.instance ?? env.EMBERPROBE_BRIDGE_INSTANCE;
    if (instance) {
        const entry = entries.find((item) => item.instanceId === instance);
        if (!entry || !isAlive(entry.pid) || exclude.has(entry.instanceId))
            throw bridgeError("BRIDGE_UNAVAILABLE", "The selected EmberProbe Agent Bridge instance is not running.", {
                searchedFrom: requested,
                instance,
                registryEntries: entries.length
            });
        if (!hasEndpoint(entry))
            throw bridgeError("BRIDGE_UNAVAILABLE", "Agent access is not enabled for the selected EmberProbe window.", {
                searchedFrom: requested,
                instance,
                registryEntries: entries.length,
                bridgeDisabledFor: entry.primaryWorkspace || "",
                reason: entry.agentAccess || "disabled"
            });
        const located = fromRegistry(entry, "instance", "");
        located.secondaryRoot = false;
        return located;
    }
    const { best, disabled } = matchRegistry(entries, target, exclude);
    if (best.length > 1)
        throw bridgeError(
            "BRIDGE_AMBIGUOUS",
            "Several EmberProbe windows have this folder open; choose one explicitly.",
            { searchedFrom: requested, instances: best.map(({ entry }) => summarize(entry)) }
        );
    if (best.length === 1 && !disabled) return fromRegistry(best[0].entry, "registry", best[0].matchedRoot);
    throw bridgeError("BRIDGE_UNAVAILABLE", "EmberProbe Agent Bridge descriptor is unavailable.", {
        searchedFrom: requested,
        registryEntries: entries.length,
        ...(disabled
            ? { bridgeDisabledFor: disabled.primaryWorkspace || "", reason: disabled.agentAccess || "disabled" }
            : {})
    });
}

module.exports = {
    BRIDGE_PROTOCOL,
    MIN_CLIENT_PROTOCOL,
    CLIENT_PROTOCOL,
    MIN_BRIDGE_PROTOCOL,
    REGISTRY_DIR,
    canonicalPath,
    isWithin,
    isAlive,
    resolveTarget,
    registryDirs,
    wellKnownRegistryDirs,
    readRegistry,
    checkProtocol,
    availableWorkspaces,
    refreshWorkspace,
    resolveWorkspace,
    locate
};
