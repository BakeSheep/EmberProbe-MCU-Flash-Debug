"use strict";
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");
const { editConfig, isConfigUpToDate, readEntry, removeConfig, yamlTargets } = require("./mcpConfigEdits");

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const FILE_CLIENTS = Object.freeze([
    "claude",
    "codex",
    "gemini",
    "grokbuild",
    "opencode",
    "antigravity",
    "copilotCli",
    "dsh",
    "kimi",
    "mcode",
    "workbuddy",
    "codebuddy",
    "hermes",
    "pi",
    "omp",
    "zcode",
    "qoder"
]);
const OMP_RESERVED_DEVICES = /^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)$/;

async function exists(file, io) {
    try {
        await io.stat(file);
        return true;
    } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
    }
}

function trimmedEnv(env, key) {
    const value = env[key];
    return typeof value === "string" ? value.trim() : "";
}

function absolute(value, fallback) {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed) return fallback;
    if (!path.isAbsolute(trimmed)) throw new Error("MCP configuration overrides must use absolute paths");
    return trimmed;
}

async function editionDirs(home, env, editions, io) {
    const configured = editions
        .map((edition) => trimmedEnv(env, edition.envKey))
        .filter(Boolean)
        .map((dir) => absolute(dir, ""));
    if (configured.length) return configured;
    const found = [];
    for (const edition of editions) {
        const dir = path.join(home, edition.dirName);
        if (await exists(dir, io)) found.push(dir);
    }
    return found.length ? found : [path.join(home, editions[0].dirName)];
}

function normalizeOmpProfile(raw) {
    const name = typeof raw === "string" ? raw.trim() : "";
    if (!name || name === "default") return "";
    const reserved = name.split(".")[0].toUpperCase();
    if (
        name.length > 64 ||
        !/^[a-z0-9][a-z0-9._-]*$/.test(name) ||
        name.endsWith(".") ||
        OMP_RESERVED_DEVICES.test(reserved)
    ) {
        throw new Error("Invalid Oh My Pi profile");
    }
    return name;
}

function ompTarget(home, env) {
    const rawDir = trimmedEnv(env, "PI_CONFIG_DIR").replace(/^[\\/]+/, "");
    const segments = (rawDir || ".omp").split(/[\\/]+/).filter(Boolean);
    if (segments.some((part) => part === "..")) {
        throw new Error("PI_CONFIG_DIR must stay inside the home directory");
    }
    const root = path.join(home, ...segments);
    const selected = env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE;
    const profile = normalizeOmpProfile(selected);
    if (profile) return path.join(root, "profiles", profile, "agent", "mcp.json");
    let inheritedProfile = "";
    try {
        inheritedProfile = normalizeOmpProfile(env.PI_PROFILE);
    } catch {
        inheritedProfile = "";
    }
    const rawAgent = trimmedEnv(env, "PI_CODING_AGENT_DIR");
    const inheritedPath = inheritedProfile ? path.join(root, "profiles", inheritedProfile, "agent") : "";
    const agentDir = rawAgent && rawAgent !== inheritedPath ? absolute(rawAgent, "") : path.join(root, "agent");
    return path.join(agentDir, "mcp.json");
}

async function codebuddyTargets(home, env, io) {
    const override = absolute(env.CODEBUDDY_CONFIG_DIR, "");
    const configDir = override || path.join(home, ".codebuddy");
    const baseDir = override || home;
    const candidates = [
        path.join(configDir, ".mcp.json"),
        path.join(configDir, "mcp.json"),
        path.join(baseDir, ".codebuddy.json")
    ];
    const absent = [];
    for (const file of candidates) {
        if (await exists(file, io)) return { targets: [file], absent };
        absent.push(file);
    }
    return { targets: [candidates[0]] };
}

async function workbuddyTargets(home, env, io) {
    const dirs = await editionDirs(
        home,
        env,
        [
            { envKey: "WORKBUDDY_CONFIG_DIR", dirName: ".workbuddy" },
            { envKey: "WORKBUDDY_AI_CONFIG_DIR", dirName: ".workbuddy-ai" }
        ],
        io
    );
    const targets = [];
    const absent = [];
    for (const dir of dirs) {
        const preferred = path.join(dir, ".mcp.json");
        if (await exists(preferred, io)) targets.push(preferred);
        else {
            targets.push(path.join(dir, "mcp.json"));
            absent.push(preferred);
        }
    }
    return absent.length ? { targets, absent } : { targets };
}

function hermesTargets(home, env, platform) {
    const override = absolute(env.HERMES_HOME, "");
    if (override) return { targets: [path.join(override, "config.yaml")] };
    if (platform === "win32") {
        const base = absolute(env.LOCALAPPDATA, "") || path.join(home, "AppData", "Local");
        return { targets: [path.join(base, "hermes", "config.yaml")] };
    }
    return { targets: [path.join(home, ".hermes", "config.yaml")] };
}

async function opencodeTargets(home, env, io) {
    if (trimmedEnv(env, "OPENCODE_CONFIG")) return { targets: [absolute(env.OPENCODE_CONFIG, "")] };
    const global = path.join(absolute(env.XDG_CONFIG_HOME, path.join(home, ".config")), "opencode");
    const jsoncFile = path.join(global, "opencode.jsonc");
    if (await exists(jsoncFile, io)) return { targets: [jsoncFile] };
    const jsonFile = path.join(global, "opencode.json");
    return (await exists(jsonFile, io)) ? { targets: [jsonFile], absent: [jsoncFile] } : { targets: [jsonFile] };
}

// Only user-level files: project configuration belongs to the project, and its owner may keep a binding there.
/** @param {string} client @param {{ home?: string, env?: NodeJS.ProcessEnv, io?: any, platform?: string }} [options] */
async function configTargets(
    client,
    { home = os.homedir(), env = process.env, io = fs, platform = process.platform } = {}
) {
    if (client === "cursor") return { targets: [path.join(home, ".cursor", "mcp.json")] };
    if (!FILE_CLIENTS.includes(client)) throw new Error(`No configuration file adapter for MCP client: ${client}`);
    if (client === "dsh") {
        const root = absolute(env.DSH_HOME, path.join(home, ".dsh"));
        const targets = ["web", "desktop"].map((name) => path.join(root, "profiles", name, "cordis.patch.yml"));
        for (const name of ["headless", "acp"]) {
            const file = path.join(root, "profiles", name, "cordis.patch.yml");
            if (await exists(file, io)) targets.push(file);
        }
        return { targets, guard: path.join(root, "cordis.patch.yml") };
    }
    if (client === "claude") {
        const dir = absolute(env.CLAUDE_CONFIG_DIR, path.join(home, ".claude"));
        return { targets: [path.join(dir === path.join(home, ".claude") ? home : dir, ".claude.json")] };
    }
    if (client === "codex")
        return { targets: [path.join(absolute(env.CODEX_HOME, path.join(home, ".codex")), "config.toml")] };
    if (client === "gemini") return { targets: [path.join(home, ".gemini", "settings.json")] };
    if (client === "grokbuild") return { targets: [path.join(home, ".grok", "config.toml")] };
    if (client === "antigravity") return { targets: [path.join(home, ".gemini", "config", "mcp_config.json")] };
    if (client === "copilotCli")
        return { targets: [path.join(absolute(env.COPILOT_HOME, path.join(home, ".copilot")), "mcp-config.json")] };
    if (client === "kimi")
        return { targets: [path.join(absolute(env.KIMI_CODE_HOME, path.join(home, ".kimi-code")), "mcp.json")] };
    if (client === "mcode") {
        const override = trimmedEnv(env, "MINIMAX_DATA_DIR") || trimmedEnv(env, "MAVIS_DATA_DIR");
        return { targets: [path.join(absolute(override, path.join(home, ".minimax")), "mcp.json")] };
    }
    if (client === "workbuddy") return workbuddyTargets(home, env, io);
    if (client === "codebuddy") return codebuddyTargets(home, env, io);
    if (client === "hermes") return hermesTargets(home, env, platform);
    if (client === "pi") {
        const dir = absolute(env.PI_CODING_AGENT_DIR, path.join(home, ".pi", "agent"));
        return { targets: [path.join(dir, "mcp.json")] };
    }
    if (client === "omp") return { targets: [ompTarget(home, env)] };
    if (client === "zcode") return { targets: [path.join(home, ".zcode", "cli", "config.json")] };
    if (client === "qoder") {
        const dirs = await editionDirs(
            home,
            env,
            [
                { envKey: "QODER_CONFIG_DIR", dirName: ".qoder" },
                { envKey: "QODERCN_CONFIG_DIR", dirName: ".qoder-cn" }
            ],
            io
        );
        return { targets: dirs.map((dir) => path.join(dir, "settings.json")) };
    }
    return opencodeTargets(home, env, io);
}

async function snapshot(file, io) {
    try {
        const stat = await io.stat(file);
        if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES)
            throw new Error("MCP configuration must be a file of at most 2 MiB");
        const previous = await io.readFile(file);
        if (previous.length > MAX_CONFIG_BYTES) throw new Error("MCP configuration exceeds 2 MiB");
        return { previous, mode: stat.mode & 0o777 };
    } catch (error) {
        if (error.code === "ENOENT") return { previous: null, mode: 0o600 };
        throw error;
    }
}

async function canonical(file, io) {
    try {
        return await io.realpath(file);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        const parent = path.dirname(file);
        if (parent === file) return file;
        return path.join(await canonical(parent, io), path.basename(file));
    }
}

// Rejects invalid UTF-8 rather than replacing bytes in a user-owned configuration file.
function configText(previous) {
    const text = previous?.toString("utf8") || "";
    if (previous && !Buffer.from(text).equals(previous)) throw new Error("MCP configuration must use UTF-8");
    return text.startsWith("\ufeff") ? { bom: "\ufeff", body: text.slice(1) } : { bom: "", body: text };
}

async function preparePlan(client, options, transform) {
    const io = options.io || fs;
    const { targets, guard, absent = [] } = await configTargets(client, options);
    const files = [];
    const seen = new Set();
    for (const target of targets) {
        const file = await canonical(target, io);
        if (seen.has(file)) {
            files.find((entry) => entry.file === file).sources.push(target);
            continue;
        }
        seen.add(file);
        const original = await snapshot(file, io);
        const { bom, body } = configText(original.previous);
        const next = Buffer.from(bom + transform(body));
        if (next.length > MAX_CONFIG_BYTES) throw new Error("MCP configuration exceeds 2 MiB");
        files.push({ file, sources: [target], ...original, next });
    }
    const guards = [];
    for (const source of absent) {
        const file = await canonical(source, io);
        const original = await snapshot(file, io);
        if (original.previous)
            throw new Error("MCP configuration changed during installation; retry to review the current files");
        guards.push({ file, sources: [source], ...original });
    }
    if (guard) {
        const file = await canonical(guard, io);
        const original = await snapshot(file, io);
        if (original.previous && yamlTargets(original.previous.toString("utf8")).targets.length) {
            throw new Error(
                "DSH home cordis.patch.yml overrides EmberProbe; edit that entry before installing profiles"
            );
        }
        guards.push({ file, sources: [guard], ...original });
    }
    return { client, files, guards };
}

function prepareClientInstall(client, snippet, options = {}) {
    return preparePlan(client, options, (text) => editConfig(client, text, snippet));
}

async function prepareClientUninstall(client, options = {}) {
    const plan = await preparePlan(client, options, (text) => removeConfig(client, text));
    // A file that never existed stays absent instead of being created empty.
    return { ...plan, files: plan.files.filter((entry) => entry.previous) };
}

/**
 * Compares the configured entry with what an installation would leave there, so the fields a client or user added
 * themselves do not read as outdated. Read-only; configuration that cannot be read throws.
 * @returns {Promise<{ state: "notInstalled" | "installed" | "outdated", files: string[] }>}
 */
async function clientStatus(client, snippet, options = {}) {
    const io = options.io || fs;
    const { targets } = await configTargets(client, options);
    let found = 0;
    let current = 0;
    for (const target of targets) {
        const { body } = configText((await snapshot(await canonical(target, io), io)).previous);
        const entry = readEntry(client, body);
        if (entry === undefined) continue;
        found++;
        if (isConfigUpToDate(client, body, snippet)) current++;
    }
    const state = !found ? "notInstalled" : current === targets.length ? "installed" : "outdated";
    return { state, files: targets };
}

async function assertUnchanged(entry, io) {
    const current = await snapshot(entry.file, io);
    const modeChanged = process.platform !== "win32" && entry.previous !== null && current.mode !== entry.mode;
    if (
        modeChanged ||
        !(entry.previous === null ? current.previous === null : current.previous?.equals(entry.previous))
    ) {
        throw new Error("MCP configuration changed during installation; retry to review the current files");
    }
    // A profile symlink/junction may have changed since the preview. Do not write through a new target.
    for (const source of entry.sources) {
        if ((await canonical(source, io)) !== entry.file)
            throw new Error("MCP configuration path changed during installation");
    }
}

async function stageFile(entry, bytes, io, staged) {
    const temp = entry.file + `.emberprobe-${randomUUID()}.tmp`;
    const handle = await io.open(temp, "wx", entry.mode);
    // Track only files we created. An exclusive-create failure must never delete someone else's file.
    staged.push(temp);
    try {
        await handle.writeFile(bytes);
    } finally {
        await handle.close();
    }
    return temp;
}

async function commitClientInstall(plan, { io = fs } = {}) {
    const changed = plan.files.filter((entry) => !entry.previous?.equals(entry.next));
    const locks = [];
    const staged = [];
    const committed = [];
    let failure;
    try {
        for (const entry of [...changed].sort((a, b) => a.file.localeCompare(b.file))) {
            await assertUnchanged(entry, io);
            await io.mkdir(path.dirname(entry.file), { recursive: true });
            const file = entry.file + (plan.client === "dsh" ? ".lock" : ".emberprobe.lock");
            let handle;
            try {
                handle = await io.open(file, "wx", 0o600);
            } catch (error) {
                if (error.code === "EEXIST")
                    throw new Error("MCP configuration is locked by another writer; retry after it finishes");
                throw error;
            }
            locks.push({ file, handle });
            await handle.writeFile(String(process.pid));
        }
        for (const entry of [...plan.files, ...plan.guards]) await assertUnchanged(entry, io);
        for (const entry of changed) {
            await stageFile(entry, entry.next, io, staged);
        }
        for (let index = 0; index < changed.length; index++) {
            const entry = changed[index];
            for (const guard of plan.guards) await assertUnchanged(guard, io);
            await assertUnchanged(entry, io);
            await io.rename(staged[index], entry.file);
            committed.push(entry);
        }
        for (const guard of plan.guards) await assertUnchanged(guard, io);
    } catch (error) {
        const rollbackErrors = [];
        for (const entry of committed.reverse()) {
            try {
                const current = await snapshot(entry.file, io);
                if (!current.previous?.equals(entry.next))
                    throw new Error("A newer MCP configuration was preserved during rollback");
                for (const source of entry.sources) {
                    if ((await canonical(source, io)) !== entry.file)
                        throw new Error("A newer MCP configuration path was preserved during rollback");
                }
                if (entry.previous === null) await io.unlink(entry.file);
                else {
                    const temp = await stageFile(entry, entry.previous, io, staged);
                    await io.rename(temp, entry.file);
                }
            } catch (failure) {
                rollbackErrors.push(failure);
            }
        }
        failure = rollbackErrors.length
            ? new AggregateError(
                  [error, ...rollbackErrors],
                  "MCP installation failed; rollback could not restore every file"
              )
            : error;
    } finally {
        const failures = [];
        for (const file of staged) {
            try {
                await io.unlink(file);
            } catch (error) {
                if (error.code !== "ENOENT") failures.push(error);
            }
        }
        for (const { file, handle } of locks.reverse()) {
            try {
                await handle.close();
                await io.unlink(file);
            } catch (error) {
                failures.push(error);
            }
        }
        if (failures.length)
            failure = new AggregateError(
                [...(failure ? [failure] : []), ...failures],
                "MCP configuration temporary-file cleanup failed"
            );
    }
    if (failure) throw failure;
    return { files: plan.files.map((entry) => entry.file), changed: changed.length };
}

module.exports = {
    FILE_CLIENTS,
    MAX_CONFIG_BYTES,
    clientStatus,
    configTargets,
    prepareClientInstall,
    prepareClientUninstall,
    commitClientInstall
};
