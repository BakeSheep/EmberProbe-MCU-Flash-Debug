"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { CACHE_KEYS } = require("../cacheKeys");
const { leavesDirectory } = require("../fileIdentity");
const { cleanWindowsPath, isSafeCfg } = require("../validation");
const { frontendConfiguration } = require("./frontendSettings");

function normalizeBindingEntry(key, raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const text = (v) => (typeof v === "string" ? v.trim() : "");
    const elf = text(raw.elf);
    const mcu = text(raw.mcu);
    const svd = text(raw.svd);
    const buildCommand = text(raw.buildCommand);
    const cmakePreset = text(raw.cmakePreset);
    const expectedChip = text(raw.expectedChip);
    const branch = text(raw.branch);
    const label = text(raw.label) || key;
    const aliases = Array.isArray(raw.aliases)
        ? raw.aliases.map((item) => text(item)).filter(Boolean)
        : [];
    if (!elf && !mcu && !svd && !buildCommand && !cmakePreset) return null;
    return {
        key,
        label,
        aliases,
        elf,
        mcu,
        svd,
        buildCommand,
        cmakePreset,
        expectedChip,
        branch
    };
}

function readSlotBindings(vscode) {
    const raw = frontendConfiguration(vscode)?.get?.("kittyLink.slotBindings", {});
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const normalized = {};
    for (const [key, value] of Object.entries(raw)) {
        const cleanKey = String(key || "").trim();
        if (!cleanKey) continue;
        const entry = normalizeBindingEntry(cleanKey, value);
        if (entry) normalized[cleanKey] = entry;
    }
    return normalized;
}

function matchesAliasBoundary(aliasLower, keyLower) {
    if (aliasLower === keyLower) return true;
    if (!aliasLower.startsWith(keyLower)) return false;
    const next = aliasLower.charAt(keyLower.length);
    return next === "" || /[\s\-_.:/（(【[]/.test(next);
}

/**
 * Resolve a KittyLink receiver slot to its workspace profile binding.
 * Precedence:
 *  1. Exact case-insensitive match on receiver alias
 *  2. Longest prefix/boundary match on receiver alias (e.g. "heavyA-底盘" -> "heavyA" over "heavy")
 *  3. Explicit slot key "slot:<N>" or "<N>"
 */
function candidateNamesFor(entry) {
    const names = [entry.key, ...(Array.isArray(entry.aliases) ? entry.aliases : [])];
    return names.map((name) => String(name || "").trim()).filter(Boolean);
}

function resolveSlotBinding(bindings, { slot, alias } = {}) {
    if (!bindings || typeof bindings !== "object") return null;
    const entries = Object.entries(bindings);
    if (!entries.length) return null;

    const aliasClean = String(alias || "").trim();
    const aliasLower = aliasClean.toLowerCase();

    if (aliasLower) {
        for (const [, entry] of entries) {
            if (candidateNamesFor(entry).some((name) => name.toLowerCase() === aliasLower)) return entry;
        }
        const prefixMatches = [];
        for (const [, entry] of entries) {
            for (const name of candidateNamesFor(entry)) {
                const keyLower = name.toLowerCase();
                if (/^(?:slot:)?\d+$/.test(keyLower)) continue;
                if (matchesAliasBoundary(aliasLower, keyLower)) {
                    prefixMatches.push({ entry, matchLen: keyLower.length });
                }
            }
        }
        if (prefixMatches.length) {
            prefixMatches.sort((a, b) => b.matchLen - a.matchLen);
            return prefixMatches[0].entry;
        }
    }

    if (Number.isInteger(slot) && slot >= 0) {
        const slotKey = `slot:${slot}`;
        const bareKey = String(slot);
        for (const [, entry] of entries) {
            const keyLower = entry.key.toLowerCase();
            if (keyLower === slotKey || keyLower === bareKey) return entry;
        }
    }

    return null;
}

function resolveWorkspaceFile(workspaceRoot, relativeOrAbsPath) {
    const raw = String(relativeOrAbsPath || "").trim();
    if (!raw || !workspaceRoot) return "";
    const resolvedRoot = path.resolve(workspaceRoot);
    const resolvedTarget = path.resolve(resolvedRoot, raw);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (leavesDirectory(rel)) {
        throw Object.assign(new Error(`Bound path must stay inside the workspace: ${raw}`), {
            code: "KITTYLINK_BINDING_OUTSIDE_WORKSPACE"
        });
    }
    return cleanWindowsPath(resolvedTarget);
}

async function applySlotBinding({ host, vscode, slot, alias, binding } = {}) {
    if (!host || !vscode || !binding) return { applied: false, changed: false };
    const workspaceRoot = vscode.workspace?.workspaceFolders?.[0]?.uri?.fsPath || "";
    const state = host._context?.workspaceState;
    if (!state) return { applied: false, changed: false };

    let changed = false;
    const result = { applied: true, changed: false, binding, slot, alias, elfPath: "", mcu: "", svdPath: "" };

    if (binding.elf && workspaceRoot) {
        const elfPath = resolveWorkspaceFile(workspaceRoot, binding.elf);
        result.elfPath = elfPath;
        if (state.get(CACHE_KEYS.elfPath) !== elfPath) {
            await state.update(CACHE_KEYS.elfPath, elfPath);
            changed = true;
        }
    }

    if (binding.mcu && isSafeCfg(binding.mcu)) {
        result.mcu = binding.mcu;
        if (state.get(CACHE_KEYS.mcuCore) !== binding.mcu) {
            await state.update(CACHE_KEYS.mcuCore, binding.mcu);
            changed = true;
        }
    }

    if (binding.svd && workspaceRoot) {
        const svdPath = resolveWorkspaceFile(workspaceRoot, binding.svd);
        if (fs.existsSync(svdPath)) {
            result.svdPath = svdPath;
            if (state.get(CACHE_KEYS.svdPath) !== svdPath) {
                await state.update(CACHE_KEYS.svdPath, svdPath);
                changed = true;
            }
        }
    }

    result.changed = changed;
    if (changed) {
        host.debugLaunch?.scheduleGdbWarmup?.(0);
        await host._elfView?.refreshBindings?.().catch?.(() => {});
        await host._svdManager?.syncStatus?.().catch?.(() => {});
        await host.updateView?.().catch?.(() => {});
    }
    return result;
}

function writeTerminalLine(emitter, text) {
    if (!emitter) return;
    emitter.fire(String(text || "").replace(/\r?\n/g, "\r\n"));
}

function spawnBuildCommand({ vscode, runner, command, args, shell, cwd, title, spawnFn = spawn }) {
    const acquired = vscode?.window?.createTerminal && runner?.acquireTerminal ? runner.acquireTerminal(vscode) : null;
    const writeEmitter = acquired?.writeEmitter || null;
    const signal = acquired?.signal;
    if (acquired?.terminal) acquired.terminal.show(true);
    if (acquired && !acquired.created) writeEmitter?.fire("\r\n");
    writeTerminalLine(writeEmitter, `\x1b[1;36m${title}\x1b[0m\r\n`);
    writeTerminalLine(writeEmitter, `${command}${args.length ? ` ${args.join(" ")}` : ""}\r\n`);

    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(
                Object.assign(new Error("Slot build cancelled"), {
                    code: "flash.buildCancelled",
                    i18nKey: "flash.buildCancelled"
                })
            );
            return;
        }
        let settled = false;
        let child;
        const cleanup = () => {
            if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        };
        const finishError = (error) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
        };
        const onAbort = () => {
            if (child && child.exitCode == null && child.signalCode == null) {
                try {
                    child.kill();
                } catch {
                    // Process already exited.
                }
            }
            finishError(
                Object.assign(new Error("Slot build cancelled"), {
                    code: "flash.buildCancelled",
                    i18nKey: "flash.buildCancelled"
                })
            );
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });

        try {
            child = spawnFn(command, args, { cwd, shell });
        } catch (error) {
            finishError(error);
            return;
        }

        child.stdout?.on("data", (chunk) => writeTerminalLine(writeEmitter, chunk.toString("utf8")));
        child.stderr?.on("data", (chunk) => writeTerminalLine(writeEmitter, chunk.toString("utf8")));
        child.once("error", (error) => finishError(error));
        child.once("close", (code, exitSignal) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (exitSignal || code == null) {
                writeTerminalLine(writeEmitter, "\r\n\x1b[1;33mBuild cancelled\x1b[0m\r\n");
                reject(
                    Object.assign(new Error("Slot build cancelled"), {
                        code: "flash.buildCancelled",
                        i18nKey: "flash.buildCancelled"
                    })
                );
                return;
            }
            if (code !== 0) {
                writeTerminalLine(writeEmitter, `\r\n\x1b[1;31m✗ Build failed (exit code ${code})\x1b[0m\r\n`);
                reject(
                    Object.assign(new Error(`Build failed (exit code ${code})`), {
                        code: "flash.buildFailed",
                        i18nKey: "flash.buildFailed",
                        i18nParams: { code }
                    })
                );
                return;
            }
            writeTerminalLine(writeEmitter, "\r\n\x1b[1;32m✓ Build succeeded\x1b[0m\r\n");
            resolve({ tool: "kittylink-binding", code: 0 });
        });
    });
}

async function runSlotBuild({ vscode, runner, binding, workspaceRoot, spawnFn = spawn }) {
    if (!binding) return null;
    if (vscode?.workspace?.isTrusted === false) {
        throw Object.assign(new Error("Workspace is not trusted"), {
            code: "flash.buildUntrusted",
            i18nKey: "flash.buildUntrusted"
        });
    }
    const cwd = workspaceRoot || vscode?.workspace?.workspaceFolders?.[0]?.uri?.fsPath;
    if (!cwd) {
        throw Object.assign(new Error("Open a workspace first"), { code: "NO_WORKSPACE" });
    }
    const title = `EmberProbe KittyLink Build (${binding.label || binding.key})`;
    if (binding.buildCommand) {
        return spawnBuildCommand({
            vscode,
            runner,
            command: binding.buildCommand,
            args: [],
            shell: true,
            cwd,
            title,
            spawnFn
        });
    }
    if (binding.cmakePreset) {
        await spawnBuildCommand({
            vscode,
            runner,
            command: "cmake",
            args: ["--preset", binding.cmakePreset],
            shell: false,
            cwd,
            title: `${title} [configure]`,
            spawnFn
        });
        return spawnBuildCommand({
            vscode,
            runner,
            command: "cmake",
            args: ["--build", "--preset", binding.cmakePreset],
            shell: false,
            cwd,
            title: `${title} [build]`,
            spawnFn
        });
    }
    return null;
}

function checkExpectedChip({ chipInfo, binding }) {
    const expected = String(binding?.expectedChip || "").trim();
    if (!expected || !chipInfo) return { ok: true, expected, actual: "" };
    const candidates = [chipInfo.chipName, chipInfo.chip, chipInfo.family, chipInfo.deviceName, chipInfo.idcode]
        .filter((item) => item !== undefined && item !== null && String(item).trim() !== "")
        .map((item) => String(item).trim());
    if (!candidates.length) return { ok: true, expected, actual: "" };
    const expectedLower = expected.toLowerCase();
    const matched = candidates.some((item) => {
        const lower = item.toLowerCase();
        return lower === expectedLower || lower.includes(expectedLower) || expectedLower.includes(lower);
    });
    return { ok: matched, expected, actual: candidates[0] };
}

module.exports = {
    normalizeBindingEntry,
    readSlotBindings,
    resolveSlotBinding,
    resolveWorkspaceFile,
    applySlotBinding,
    runSlotBuild,
    checkExpectedChip
};
