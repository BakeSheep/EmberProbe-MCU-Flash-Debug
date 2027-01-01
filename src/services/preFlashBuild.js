"use strict";
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { inspectElf } = require("../elfFile");
const { killTree } = require("./processTree");
const { leavesDirectory, normalizeFileIdentity, workspaceOutputPath } = require("../fileIdentity");
const { frontendConfiguration } = require("./frontendSettings");

const CMAKE_TOOLS_EXTENSION_ID = "ms-vscode.cmake-tools";
const MAX_PARENT_SEARCH_DEPTH = 5;
const CANDIDATE_BUILD_DIRS = Object.freeze([
    "build",
    path.join("build", "Debug"),
    path.join("build", "Release"),
    "cmake-build-debug",
    "cmake-build-release",
    path.join("out", "build")
]);

const activeBuilds = new WeakMap();

function isBuildBeforeFlashEnabled(vscode) {
    return frontendConfiguration(vscode)?.get?.("flash.buildBeforeFlash", false) === true;
}

function isBuildRunning(host) {
    return !!(host && activeBuilds.get(host));
}

function createBuildError(i18nKey, fallbackMessage, i18nParams = undefined) {
    return Object.assign(new Error(fallbackMessage), {
        i18nKey,
        code: i18nKey,
        ...(i18nParams ? { i18nParams } : {})
    });
}

function hasCmakeCache(dir, existsSync) {
    return !!dir && existsSync(path.join(dir, "CMakeCache.txt"));
}

function isInsideRoot(target, root) {
    const rel = path.relative(root, target);
    return !leavesDirectory(rel);
}

function findCmakeBuildDir(elfPath, workspaceFolders = [], deps = {}) {
    const existsSync = deps.existsSync || fs.existsSync;
    const roots = (Array.isArray(workspaceFolders) ? workspaceFolders : [])
        .map((folder) => (typeof folder === "string" ? folder : folder?.uri?.fsPath))
        .filter(Boolean)
        .map((root) => path.resolve(root));

    let candidateRoots = roots;
    if (elfPath) {
        const resolvedElf = path.resolve(elfPath);
        // In a multi-root workspace another project's successful build says nothing about this ELF.
        const matchingRoot = roots
            .filter((root) => isInsideRoot(resolvedElf, root))
            .sort((a, b) => b.length - a.length)[0];
        if (matchingRoot) candidateRoots = [matchingRoot];
        else if (roots.length > 1) candidateRoots = [];
        let current = path.dirname(resolvedElf);
        for (let depth = 0; depth <= MAX_PARENT_SEARCH_DEPTH; depth++) {
            if (matchingRoot && !isInsideRoot(current, matchingRoot)) break;
            if (hasCmakeCache(current, existsSync)) return current;
            const parent = path.dirname(current);
            if (parent === current) break;
            if (matchingRoot && path.resolve(current) === matchingRoot) break;
            current = parent;
        }
    }

    for (const root of candidateRoots) {
        for (const candidate of CANDIDATE_BUILD_DIRS) {
            const dir = path.join(root, candidate);
            if (hasCmakeCache(dir, existsSync)) return dir;
        }
    }
    return "";
}

// Hosts with their own build bridge own target selection and cancellation.
function makeBuildSettings(vscode, elfPath) {
    if (vscode?.workspace?.buildBeforeFlash) return null;
    const folder = elfPath && vscode?.workspace?.getWorkspaceFolder?.(vscode.Uri.file(elfPath));
    const make = frontendConfiguration(vscode, folder?.uri)?.get("flash.make", null);
    return make == null ? null : { root: folder?.uri?.fsPath, make };
}

function realpathSync(file) {
    return fs.realpathSync.native ? fs.realpathSync.native(file) : fs.realpathSync(file);
}

function makePlan({ root, make }, elfPath, resolveRealpath = realpathSync) {
    if (!make || typeof make !== "object" || Array.isArray(make))
        throw createBuildError("flash.makeConfig", "Invalid Make build settings");
    const { cwd, target = "", elf } = make;
    if (
        typeof cwd !== "string" ||
        !cwd.trim() ||
        path.isAbsolute(cwd) ||
        typeof elf !== "string" ||
        !elf.trim() ||
        typeof target !== "string" ||
        (target && !/^[A-Za-z0-9_./+][A-Za-z0-9_./+-]*$/.test(target)) ||
        Object.keys(make).some((key) => !["cwd", "target", "elf"].includes(key))
    )
        throw createBuildError("flash.makeConfig", "Invalid Make build settings");
    if (!root || !path.isAbsolute(elfPath))
        throw createBuildError("flash.makeElf", "Select the configured Make output");

    const dir = path.resolve(root, cwd);
    let workspace;
    let buildDir;
    try {
        workspace = resolveRealpath(root);
        if (!isInsideRoot(dir, root) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
            throw new Error("Make directory must be inside the workspace");
        }
        buildDir = resolveRealpath(dir);
    } catch {
        throw createBuildError("flash.makeConfig", "Make directory must be inside the workspace");
    }
    if (!buildDir || !isInsideRoot(buildDir, workspace))
        throw createBuildError("flash.makeConfig", "Make directory must be inside the workspace");

    let file = "";
    try {
        // Keep GNU Make's search order and the actual spelling even on case-insensitive volumes.
        const entries = fs.readdirSync(buildDir);
        const candidate = ["GNUmakefile", "makefile", "Makefile"].find((name) => entries.includes(name));
        const makefilePath = candidate ? path.join(buildDir, candidate) : "";
        if (
            makefilePath &&
            fs.statSync(makefilePath, { throwIfNoEntry: false })?.isFile() &&
            isInsideRoot(resolveRealpath(makefilePath), workspace)
        ) {
            file = candidate;
        }
    } catch {
        file = "";
    }
    if (!file) throw createBuildError("flash.makeFileMissing", "No Makefile inside the workspace");

    let output;
    let outputIdentity;
    try {
        output = workspaceOutputPath(buildDir, elf);
        outputIdentity = normalizeFileIdentity(output);
        const existing = fs.lstatSync(output, { throwIfNoEntry: false });
        if (
            normalizeFileIdentity(path.resolve(dir, elf.trim())) !== normalizeFileIdentity(path.resolve(elfPath)) ||
            (existing && (!existing.isFile() || normalizeFileIdentity(resolveRealpath(output)) !== outputIdentity))
        ) {
            throw new Error("Select the configured Make output");
        }
    } catch {
        throw createBuildError("flash.makeElf", "Select the configured Make output");
    }
    return { buildDir, args: ["-f", file, ...(target ? ["--", target] : [])], output, outputIdentity, elfPath };
}

function writeTerminalLine(emitter, text) {
    if (!emitter) return;
    const normalized = String(text || "").replace(/\r?\n/g, "\r\n");
    emitter.fire(normalized);
}

async function runCliBuild({
    vscode,
    runner,
    buildDir,
    spawnFn,
    killTreeFn = killTree,
    resolveRealpath = realpathSync,
    make = undefined
}) {
    const command = make ? "make" : "cmake";
    const label = make ? "Make" : "CMake";
    const args = make?.args || ["--build", buildDir];
    const missing = (error) => {
        if (error?.code !== "ENOENT") return error;
        return make
            ? createBuildError("flash.makeMissing", "make command not found")
            : createBuildError("flash.buildCommandMissing", "cmake command not found");
    };
    const acquired = vscode?.window?.createTerminal && runner?.acquireTerminal ? runner.acquireTerminal(vscode) : null;
    const writeEmitter = acquired?.writeEmitter || null;
    const signal = acquired?.signal;
    if (acquired?.terminal) acquired.terminal.show(true);
    if (acquired && !acquired.created) writeEmitter?.fire("\r\n");
    writeTerminalLine(writeEmitter, `\x1b[1;36mEmberProbe ${label} Build\x1b[0m\r\n`);
    writeTerminalLine(
        writeEmitter,
        make ? `[${buildDir}] make ${args.join(" ")}\r\n` : `cmake --build "${buildDir}"\r\n`
    );

    let pendingKill = null;
    try {
        await new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(createBuildError("flash.buildCancelled", `${label} build cancelled`));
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
                        if (make && child.pid) pendingKill = killTreeFn(child.pid, process.platform);
                        else child.kill();
                    } catch {
                        // Process already exited.
                    }
                }
                finishError(createBuildError("flash.buildCancelled", `${label} build cancelled`));
            };
            if (signal) signal.addEventListener("abort", onAbort, { once: true });

            try {
                child = spawnFn(command, args, {
                    cwd: buildDir,
                    shell: false,
                    windowsHide: true,
                    ...(make ? { detached: process.platform !== "win32" } : {})
                });
            } catch (error) {
                finishError(missing(error));
                return;
            }

            child.stdout?.on("data", (chunk) => writeTerminalLine(writeEmitter, chunk.toString("utf8")));
            child.stderr?.on("data", (chunk) => writeTerminalLine(writeEmitter, chunk.toString("utf8")));
            child.once("error", (error) => {
                finishError(missing(error));
            });
            child.once("close", (code, exitSignal) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (exitSignal || code == null) {
                    writeTerminalLine(writeEmitter, `\r\n\x1b[1;33m${label} build cancelled\x1b[0m\r\n`);
                    reject(createBuildError("flash.buildCancelled", `${label} build cancelled`));
                    return;
                }
                if (code !== 0) {
                    writeTerminalLine(
                        writeEmitter,
                        `\r\n\x1b[1;31m✗ ${label} build failed (exit code ${code})\x1b[0m\r\n`
                    );
                    reject(
                        createBuildError("flash.buildFailed", `${label} build failed (exit code ${code})`, {
                            code,
                            tool: label
                        })
                    );
                    return;
                }
                resolve(code);
            });
        });
    } finally {
        if (pendingKill) await Promise.resolve(pendingKill).catch(() => {});
    }
    if (make) {
        if (signal?.aborted || vscode.workspace.isTrusted !== true)
            throw createBuildError("flash.buildCancelled", "Make build cancelled");
        try {
            if (
                !fs.lstatSync(make.elfPath).isFile() ||
                normalizeFileIdentity(resolveRealpath(make.elfPath)) !== make.outputIdentity
            )
                throw new Error("Make output changed location");
            const checked = await inspectElf(make.elfPath, { signal });
            if (checked.path !== make.outputIdentity) throw new Error("Make output changed location");
        } catch (error) {
            if (error?.code === "ELF_READ_CANCELLED" || signal?.aborted)
                throw createBuildError("flash.buildCancelled", "Make build cancelled");
            writeTerminalLine(writeEmitter, `\r\n\x1b[1;31m✗ Make build output is missing or invalid\x1b[0m\r\n`);
            throw createBuildError("flash.makeElf", "Missing or invalid Make output");
        }
        if (signal?.aborted || vscode.workspace.isTrusted !== true)
            throw createBuildError("flash.buildCancelled", "Make build cancelled");
    }
    writeTerminalLine(writeEmitter, `\r\n\x1b[1;32m✓ ${label} build succeeded\x1b[0m\r\n`);
    return { tool: make ? "make" : "cmake-cli", buildDir, code: 0 };
}

/**
 * @param {{ host?: any, vscode?: any, elfPath?: string, deps?: { existsSync?: typeof fs.existsSync, findCmakeBuildDir?: typeof findCmakeBuildDir, spawn?: typeof spawn, killTree?: typeof killTree, realpathSync?: typeof realpathSync } }} options
 */
async function runPreFlashBuild({ host, vscode, elfPath, deps = {} }) {
    if (vscode?.workspace?.isTrusted === false) {
        throw createBuildError("flash.buildUntrusted", "Workspace is not trusted");
    }
    if (isBuildRunning(host)) {
        throw createBuildError("flash.buildBusy", "A build is already running");
    }
    const settings = makeBuildSettings(vscode, elfPath);
    if (settings && vscode.workspace.isTrusted !== true)
        throw createBuildError("flash.buildUntrusted", "Workspace is not trusted");
    if (host) activeBuilds.set(host, true);
    try {
        if ((await vscode?.workspace?.saveAll?.(false)) === false)
            throw createBuildError("flash.saveFailed", "Could not save all files before building");

        if (JSON.stringify(settings) !== JSON.stringify(makeBuildSettings(vscode, elfPath)))
            throw createBuildError("flash.selectionChanged", "Build settings changed");
        const resolveRealpath = deps.realpathSync || realpathSync;
        const cli = {
            vscode,
            runner: host?._flashService?.runner,
            spawnFn: deps.spawn || spawn,
            killTreeFn: deps.killTree || killTree,
            resolveRealpath
        };
        if (settings) {
            if (vscode.workspace.isTrusted !== true)
                throw createBuildError("flash.buildUntrusted", "Workspace is not trusted");
            const make = makePlan(settings, elfPath, resolveRealpath);
            return await runCliBuild({ ...cli, buildDir: make.buildDir, make });
        }

        const cmakeTools = vscode?.extensions?.getExtension?.(CMAKE_TOOLS_EXTENSION_ID);
        if (vscode?.workspace?.buildBeforeFlash || (cmakeTools && vscode?.commands?.executeCommand)) {
            if (cmakeTools && !cmakeTools.isActive && typeof cmakeTools.activate === "function") {
                await cmakeTools.activate();
            }
            const exitCode = vscode.workspace.buildBeforeFlash
                ? await vscode.workspace.buildBeforeFlash(elfPath)
                : await vscode.commands.executeCommand("cmake.build");
            if (exitCode === 0) return { tool: "cmake-tools", code: 0 };
            if (exitCode == null) {
                throw createBuildError("flash.buildCancelled", "CMake build did not finish or was cancelled");
            }
            throw createBuildError("flash.buildFailed", `CMake build failed (exit code ${exitCode})`, {
                code: exitCode,
                tool: "CMake"
            });
        }

        const buildDir = (deps.findCmakeBuildDir || findCmakeBuildDir)(
            elfPath,
            vscode?.workspace?.workspaceFolders || [],
            deps
        );
        if (!buildDir) {
            throw createBuildError("flash.buildDirNotFound", "No CMakeCache.txt found");
        }
        return await runCliBuild({ ...cli, buildDir });
    } finally {
        if (host) activeBuilds.delete(host);
    }
}

module.exports = {
    CMAKE_TOOLS_EXTENSION_ID,
    isBuildBeforeFlashEnabled,
    isBuildRunning,
    makeBuildSettings,
    findCmakeBuildDir,
    runPreFlashBuild
};
