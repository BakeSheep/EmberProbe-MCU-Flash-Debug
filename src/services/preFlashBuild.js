"use strict";
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { leavesDirectory } = require("../fileIdentity");
const { frontendConfiguration } = require("./frontendSettings");

const CMAKE_PRESET = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
function validCmakePreset(value) {
    return typeof value === "string" && CMAKE_PRESET.test(value);
}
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

function writeTerminalLine(emitter, text) {
    if (!emitter) return;
    const normalized = String(text || "").replace(/\r?\n/g, "\r\n");
    emitter.fire(normalized);
}

function runCmakeCliBuild({
    vscode,
    runner,
    buildDir,
    spawnFn,
    executable = "cmake",
    cancelSignal = undefined,
    context = undefined,
    args = ["--build", buildDir]
}) {
    const acquired = vscode?.window?.createTerminal && runner?.acquireTerminal ? runner.acquireTerminal(vscode) : null;
    const writeEmitter = acquired?.writeEmitter || null;
    const signal = cancelSignal || acquired?.signal;
    if (acquired?.terminal) acquired.terminal.show(true);
    if (acquired && !acquired.created) writeEmitter?.fire("\r\n");
    writeTerminalLine(writeEmitter, `\x1b[1;36mEmberProbe CMake Build\x1b[0m\r\n`);
    writeTerminalLine(
        writeEmitter,
        `cmake ${args.map((arg) => (arg.startsWith("--") ? arg : JSON.stringify(arg))).join(" ")}\r\n`
    );

    return new Promise((resolve, reject) => {
        if (signal?.aborted || context?.aborted) {
            reject(createBuildError("flash.buildCancelled", "CMake build cancelled"));
            return;
        }
        let settled = false;
        let child;
        let off;
        const cleanup = () => {
            off?.();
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
            finishError(createBuildError("flash.buildCancelled", "CMake build cancelled"));
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        off = context?.onAbort?.(onAbort);
        if (settled) return;

        try {
            child = spawnFn(executable, args, { cwd: buildDir, shell: false });
        } catch (error) {
            if (error?.code === "ENOENT") {
                finishError(createBuildError("flash.buildCommandMissing", "cmake command not found"));
            } else {
                finishError(error);
            }
            return;
        }

        child.stdout?.on("data", (chunk) => writeTerminalLine(writeEmitter, chunk.toString("utf8")));
        child.stderr?.on("data", (chunk) => writeTerminalLine(writeEmitter, chunk.toString("utf8")));
        child.once("error", (error) => {
            if (error?.code === "ENOENT") {
                finishError(createBuildError("flash.buildCommandMissing", "cmake command not found"));
            } else {
                finishError(error);
            }
        });
        child.once("close", (code, exitSignal) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (exitSignal || code == null) {
                writeTerminalLine(writeEmitter, `\r\n\x1b[1;33mCMake build cancelled\x1b[0m\r\n`);
                reject(createBuildError("flash.buildCancelled", "CMake build cancelled"));
                return;
            }
            if (code !== 0) {
                writeTerminalLine(writeEmitter, `\r\n\x1b[1;31m✗ CMake build failed (exit code ${code})\x1b[0m\r\n`);
                reject(createBuildError("flash.buildFailed", `CMake build failed (exit code ${code})`, { code }));
                return;
            }
            writeTerminalLine(writeEmitter, `\r\n\x1b[1;32m✓ CMake build succeeded\x1b[0m\r\n`);
            resolve({ tool: "cmake-cli", buildDir, code: 0 });
        });
    });
}

/**
 * @param {{ host?: any, vscode?: any, elfPath?: string, context?:any, preset?:string, assertCurrent?:()=>void, deps?: { existsSync?: typeof fs.existsSync, findCmakeBuildDir?: typeof findCmakeBuildDir, spawn?: typeof spawn } }} options
 */
async function runPreFlashBuild({ host, vscode, elfPath, context, preset, assertCurrent, deps = {} }) {
    if (vscode?.workspace?.isTrusted === false) {
        throw createBuildError("flash.buildUntrusted", "Workspace is not trusted");
    }
    if (isBuildRunning(host)) {
        throw createBuildError("flash.buildBusy", "A build is already running");
    }
    if (host) activeBuilds.set(host, true);
    try {
        if ((await vscode?.workspace?.saveAll?.(false)) === false)
            throw createBuildError("flash.saveFailed", "Could not save all files before building");

        assertCurrent?.();
        if (preset !== undefined) {
            const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
            const cli = {
                vscode,
                context,
                runner: host?._flashService?.runner,
                buildDir: root,
                spawnFn: deps.spawn || spawn
            };
            return await runCmakePreset(cli, preset, assertCurrent);
        }
        const cmakeTools = vscode?.extensions?.getExtension?.(CMAKE_TOOLS_EXTENSION_ID);
        if (vscode?.workspace?.buildBeforeFlash || (cmakeTools && vscode?.commands?.executeCommand)) {
            if (cmakeTools && !cmakeTools.isActive && typeof cmakeTools.activate === "function") {
                await cmakeTools.activate();
            }
            assertCurrent?.();
            const exitCode = vscode.workspace.buildBeforeFlash
                ? await vscode.workspace.buildBeforeFlash(elfPath)
                : await vscode.commands.executeCommand("cmake.build");
            if (exitCode === 0) return { tool: "cmake-tools", code: 0 };
            if (exitCode == null) {
                throw createBuildError("flash.buildCancelled", "CMake build did not finish or was cancelled");
            }
            throw createBuildError("flash.buildFailed", `CMake build failed (exit code ${exitCode})`, {
                code: exitCode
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
        return await runCmakeCliBuild({
            vscode,
            context,
            runner: host?._flashService?.runner,
            buildDir,
            spawnFn: deps.spawn || spawn
        });
    } finally {
        if (host) activeBuilds.delete(host);
    }
}

// Both tool and directory come from the approved IDE or bootstrap plan.
async function runCmakePreset(cli, preset, assertCurrent) {
    if (!validCmakePreset(preset)) throw Object.assign(new Error("Invalid CMake preset"), { code: "INVALID_PARAMS" });
    await runCmakeCliBuild({ ...cli, args: ["--preset", preset] });
    assertCurrent?.();
    await runCmakeCliBuild({ ...cli, args: ["--build", "--preset", preset] });
    return { tool: "cmake-cli", preset, code: 0 };
}

module.exports = {
    CMAKE_PRESET,
    validCmakePreset,
    runCmakePreset,
    CMAKE_TOOLS_EXTENSION_ID,
    isBuildBeforeFlashEnabled,
    isBuildRunning,
    findCmakeBuildDir,
    runPreFlashBuild
};
