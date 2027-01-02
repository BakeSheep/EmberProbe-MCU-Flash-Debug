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

const TAIL_MAX_BYTES = 8192;

function createBuildError(i18nKey, fallbackMessage, i18nParams = undefined, details = undefined) {
    return Object.assign(new Error(fallbackMessage), {
        i18nKey,
        code: i18nKey,
        ...(i18nParams ? { i18nParams } : {}),
        ...(details ? { details } : {})
    });
}

function sanitizeBuildTail(raw, workspaceRoot = "") {
    if (!raw) return "";
    // Strip ANSI escape codes and redact bearer/token secrets.
    let text = String(raw)
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1<redacted>")
        .replace(
            /((?:token|password|secret|api[_-]?key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|[^\s"']+)/gi,
            "$1<redacted>"
        );
    if (workspaceRoot) {
        const rootNorm = path.resolve(workspaceRoot);
        const escapedRoot = rootNorm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        text = text.replace(new RegExp(`${escapedRoot}[\\\\/]?`, "g"), "");
    }
    // Redact remaining home directory prefixes outside the workspace.
    const home = process.env.HOME || process.env.USERPROFILE || "";
    if (home && home.length > 2) {
        const escapedHome = path.resolve(home).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        text = text.replace(new RegExp(escapedHome, "g"), "<home>");
    }
    return text.trim();
}

function createTailBuffer(maxBytes = TAIL_MAX_BYTES, workspaceRoot = "") {
    /** @type {Buffer<ArrayBufferLike>} */
    let buffer = Buffer.alloc(0);
    return {
        push(chunk) {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ""), "utf8");
            if (!bytes.length) return;
            const combined = buffer.length ? Buffer.concat([buffer, bytes]) : bytes;
            buffer = combined.length > maxBytes ? combined.subarray(combined.length - maxBytes) : combined;
        },
        text() {
            return sanitizeBuildTail(buffer.toString("utf8"), workspaceRoot);
        }
    };
}

function canonicalOrResolved(target) {
    try {
        return fs.realpathSync(target);
    } catch {
        return path.resolve(target);
    }
}

async function saveWorkspaceDocuments(vscode, workspaceRoot, options = {}) {
    const workspace = vscode?.workspace;
    if (!workspace) return { savedDocuments: 0, skippedUntitled: 0 };
    if (typeof workspace.saveWorkspaceDocuments === "function") {
        const summary = await workspace.saveWorkspaceDocuments(workspaceRoot, {
            skipUntitled: options.skipUntitled === true
        });
        if (
            !Number.isSafeInteger(summary?.savedDocuments) ||
            summary.savedDocuments < 0 ||
            !Number.isSafeInteger(summary?.skippedUntitled) ||
            summary.skippedUntitled < 0 ||
            (!options.skipUntitled && summary.skippedUntitled)
        ) {
            throw createBuildError("flash.saveFailed", "Could not save all files before building", undefined, {
                stage: "save"
            });
        }
        return { savedDocuments: summary.savedDocuments, skippedUntitled: summary.skippedUntitled };
    }
    if (Array.isArray(workspace.textDocuments) && workspaceRoot) {
        const rootReal = canonicalOrResolved(workspaceRoot);
        let savedDocuments = 0;
        let skippedUntitled = 0;
        for (const doc of workspace.textDocuments) {
            if (!doc?.isDirty) continue;
            if (doc.isUntitled) {
                if (options.skipUntitled) {
                    skippedUntitled++;
                    continue;
                }
                throw createBuildError(
                    "flash.saveFailed",
                    "Could not save all files before building: untitled dirty document",
                    undefined,
                    { stage: "save" }
                );
            }
            const filePath = doc.uri?.fsPath || doc.fileName;
            if (!filePath) continue;
            const docReal = canonicalOrResolved(filePath);
            if (!isInsideRoot(docReal, rootReal)) continue;
            const saved = await doc.save?.();
            if (saved === false) {
                throw createBuildError(
                    "flash.saveFailed",
                    `Could not save file before building: ${path.relative(rootReal, docReal)}`,
                    undefined,
                    { stage: "save", file: path.relative(rootReal, docReal) }
                );
            }
            savedDocuments++;
        }
        return { savedDocuments, skippedUntitled };
    }
    if ((await workspace.saveAll?.(false)) === false) {
        throw createBuildError("flash.saveFailed", "Could not save all files before building", undefined, {
            stage: "save"
        });
    }
    return { savedDocuments: 0, skippedUntitled: 0 };
}

function hasCmakeCache(dir, existsSync) {
    return !!dir && existsSync(path.join(dir, "CMakeCache.txt"));
}

function isInsideRoot(target, root) {
    const rel = path.relative(root, target);
    return !leavesDirectory(rel);
}

function folderRoots(workspaceFolders) {
    return (Array.isArray(workspaceFolders) ? workspaceFolders : [])
        .map((folder) => (typeof folder === "string" ? folder : folder?.uri?.fsPath))
        .filter(Boolean)
        .map((root) => path.resolve(root));
}
function elfRoot(roots, elfPath) {
    return roots.filter((root) => isInsideRoot(path.resolve(elfPath), root)).sort((a, b) => b.length - a.length)[0];
}
function findCmakeBuildDir(elfPath, workspaceFolders = [], deps = {}) {
    const existsSync = deps.existsSync || fs.existsSync;
    const roots = folderRoots(workspaceFolders);
    let candidateRoots = roots;
    if (elfPath) {
        const resolvedElf = path.resolve(elfPath);
        // In a multi-root workspace another project's successful build says nothing about this ELF.
        const matchingRoot = elfRoot(roots, resolvedElf);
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
    workspaceRoot = "",
    stage = "build",
    preset = undefined,
    spawnFn,
    executable = undefined,
    cancelSignal = undefined,
    context = undefined,
    args = undefined,
    killTreeFn = killTree,
    resolveRealpath = realpathSync,
    make = undefined
}) {
    const command = executable || (make ? "make" : "cmake");
    const label = make ? "Make" : "CMake";
    const resolvedArgs = args || make?.args || ["--build", buildDir];
    const missing = (error, meta) => {
        if (error?.code !== "ENOENT") return error;
        return make
            ? createBuildError("flash.makeMissing", "make command not found", undefined, meta)
            : createBuildError("flash.buildCommandMissing", "cmake command not found", undefined, meta);
    };
    const acquired = vscode?.window?.createTerminal && runner?.acquireTerminal ? runner.acquireTerminal(vscode) : null;
    const writeEmitter = acquired?.writeEmitter || null;
    const signal = cancelSignal || acquired?.signal;
    const tail = createTailBuffer(TAIL_MAX_BYTES, workspaceRoot || buildDir);
    const meta = (exitCode) => ({
        stage,
        buildDir,
        ...(preset ? { preset } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(tail.text() ? { diagnosticTail: tail.text() } : {})
    });
    if (acquired?.terminal) acquired.terminal.show(true);
    if (acquired && !acquired.created) writeEmitter?.fire("\r\n");
    writeTerminalLine(writeEmitter, `\x1b[1;36mEmberProbe ${label} Build\x1b[0m\r\n`);
    writeTerminalLine(
        writeEmitter,
        make
            ? `[${buildDir}] make ${resolvedArgs.join(" ")}\r\n`
            : `cmake ${resolvedArgs.map((arg) => (arg.startsWith("--") ? arg : JSON.stringify(arg))).join(" ")}\r\n`
    );

    let pendingKill = null;
    try {
        await new Promise((resolve, reject) => {
            if (signal?.aborted || context?.aborted) {
                reject(createBuildError("flash.buildCancelled", `${label} build cancelled`, undefined, meta()));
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
                        if (make && child.pid) pendingKill = killTreeFn(child.pid, process.platform);
                        else child.kill();
                    } catch {
                        // Process already exited.
                    }
                }
                finishError(createBuildError("flash.buildCancelled", `${label} build cancelled`, undefined, meta()));
            };
            if (signal) signal.addEventListener("abort", onAbort, { once: true });
            off = context?.onAbort?.(onAbort);
            if (settled) return;

            try {
                child = spawnFn(command, resolvedArgs, {
                    cwd: buildDir,
                    shell: false,
                    windowsHide: true,
                    ...(make ? { detached: process.platform !== "win32" } : {})
                });
            } catch (error) {
                finishError(missing(error, meta()));
                return;
            }

            const onChunk = (chunk) => {
                tail.push(chunk);
                writeTerminalLine(writeEmitter, chunk.toString("utf8"));
            };
            child.stdout?.on("data", onChunk);
            child.stderr?.on("data", onChunk);
            child.once("error", (error) => {
                finishError(missing(error, meta()));
            });
            child.once("close", (code, exitSignal) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (exitSignal || code == null) {
                    writeTerminalLine(writeEmitter, `\r\n\x1b[1;33m${label} build cancelled\x1b[0m\r\n`);
                    reject(createBuildError("flash.buildCancelled", `${label} build cancelled`, undefined, meta()));
                    return;
                }
                if (code !== 0) {
                    writeTerminalLine(
                        writeEmitter,
                        `\r\n\x1b[1;31m✗ ${label} build failed (exit code ${code})\x1b[0m\r\n`
                    );
                    reject(
                        createBuildError(
                            "flash.buildFailed",
                            `${label} build failed (exit code ${code})`,
                            { code, tool: label },
                            meta(code)
                        )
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
        if (signal?.aborted || context?.aborted || vscode.workspace.isTrusted !== true)
            throw createBuildError("flash.buildCancelled", "Make build cancelled", undefined, meta());
        try {
            if (
                !fs.lstatSync(make.elfPath).isFile() ||
                normalizeFileIdentity(resolveRealpath(make.elfPath)) !== make.outputIdentity
            )
                throw new Error("Make output changed location");
            const checked = await inspectElf(make.elfPath, { signal });
            if (checked.path !== make.outputIdentity) throw new Error("Make output changed location");
        } catch (error) {
            if (error?.code === "ELF_READ_CANCELLED" || signal?.aborted || context?.aborted)
                throw createBuildError("flash.buildCancelled", "Make build cancelled", undefined, meta());
            writeTerminalLine(writeEmitter, `\r\n\x1b[1;31m✗ Make build output is missing or invalid\x1b[0m\r\n`);
            throw createBuildError("flash.makeElf", "Missing or invalid Make output", undefined, meta());
        }
        if (signal?.aborted || context?.aborted || vscode.workspace.isTrusted !== true)
            throw createBuildError("flash.buildCancelled", "Make build cancelled", undefined, meta());
    }
    writeTerminalLine(writeEmitter, `\r\n\x1b[1;32m✓ ${label} build succeeded\x1b[0m\r\n`);
    const diagnosticTail = tail.text();
    return {
        tool: make ? "make" : "cmake-cli",
        stage,
        buildDir,
        ...(preset ? { preset } : {}),
        exitCode: 0,
        code: 0,
        ...(diagnosticTail ? { diagnosticTail } : {})
    };
}

/**
 * @param {{ host?: any, vscode?: any, elfPath?: string, context?: any, projectRoot?: string, assertCurrent?: () => void, deps?: { existsSync?: typeof fs.existsSync, findCmakeBuildDir?: typeof findCmakeBuildDir, spawn?: typeof spawn, killTree?: typeof killTree, realpathSync?: typeof realpathSync } }} options
 */
async function runPreFlashBuild({ host, vscode, elfPath, context, projectRoot, assertCurrent, deps = {} }) {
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
        const effectiveFolders = [
            ...(projectRoot ? [projectRoot] : []),
            ...(settings?.root ? [settings.root] : []),
            ...(vscode?.workspace?.workspaceFolders || [])
        ];
        const roots = [...new Set(folderRoots(effectiveFolders))];
        const workspaceRoot =
            (settings?.root && path.resolve(settings.root)) ||
            (elfPath && elfRoot(roots, elfPath)) ||
            (roots.length === 1 ? roots[0] : "");
        if (!workspaceRoot && roots.length > 1)
            throw createBuildError("flash.buildDirNotFound", "Cannot determine workspace for ELF", undefined, {
                stage: "configure"
            });
        await saveWorkspaceDocuments(vscode, workspaceRoot);

        if (JSON.stringify(settings) !== JSON.stringify(makeBuildSettings(vscode, elfPath)))
            throw createBuildError("flash.selectionChanged", "Build settings changed");
        assertCurrent?.();
        const resolveRealpath = deps.realpathSync || realpathSync;
        const cli = {
            vscode,
            context,
            runner: host?._flashService?.runner,
            workspaceRoot,
            stage: "build",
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

        // The global command targets the active CMake project, which can belong to a different workspace root.
        const cmakeTools = roots.length <= 1 && vscode?.extensions?.getExtension?.(CMAKE_TOOLS_EXTENSION_ID);
        let fallbackToCli = false;
        if (vscode?.workspace?.buildBeforeFlash || (cmakeTools && vscode?.commands?.executeCommand)) {
            if (cmakeTools && !cmakeTools.isActive && typeof cmakeTools.activate === "function") {
                await cmakeTools.activate();
            }
            assertCurrent?.();
            let raw;
            try {
                raw = vscode.workspace.buildBeforeFlash
                    ? await vscode.workspace.buildBeforeFlash(elfPath, { projectRoot, context })
                    : await vscode.commands.executeCommand("cmake.build");
            } catch (error) {
                if (vscode.workspace.buildBeforeFlash && error?.fallbackToCli === true) {
                    fallbackToCli = true;
                } else {
                    throw error;
                }
            }
            if (!fallbackToCli) {
                const isObj = raw && typeof raw === "object";
                const exitCode = isObj ? raw.exitCode : raw;
                const stage = isObj && typeof raw.stage === "string" ? raw.stage : "build";
                const buildDir = isObj && typeof raw.buildDir === "string" ? raw.buildDir : undefined;
                const diagnosticTail =
                    isObj && typeof raw.diagnosticTail === "string"
                        ? sanitizeBuildTail(raw.diagnosticTail, workspaceRoot)
                        : undefined;
                if (exitCode === 0) {
                    return {
                        tool: "cmake-tools",
                        stage,
                        exitCode: 0,
                        code: 0,
                        ...(buildDir ? { buildDir } : {}),
                        ...(diagnosticTail ? { diagnosticTail } : {})
                    };
                }
                if (exitCode == null) {
                    throw createBuildError(
                        "flash.buildCancelled",
                        "CMake build did not finish or was cancelled",
                        undefined,
                        {
                            stage,
                            ...(buildDir ? { buildDir } : {}),
                            ...(diagnosticTail ? { diagnosticTail } : {})
                        }
                    );
                }
                throw createBuildError(
                    "flash.buildFailed",
                    `CMake build failed (exit code ${exitCode})`,
                    { code: exitCode, tool: "CMake" },
                    {
                        stage,
                        exitCode,
                        ...(buildDir ? { buildDir } : {}),
                        ...(diagnosticTail ? { diagnosticTail } : {})
                    }
                );
            }
        }

        const buildDir = (deps.findCmakeBuildDir || findCmakeBuildDir)(elfPath, effectiveFolders, deps);
        if (!buildDir) {
            throw createBuildError("flash.buildDirNotFound", "No CMakeCache.txt found", undefined, {
                stage: "configure"
            });
        }
        return await runCliBuild({ ...cli, buildDir });
    } finally {
        if (host) activeBuilds.delete(host);
    }
}

module.exports = {
    TAIL_MAX_BYTES,
    sanitizeBuildTail,
    saveWorkspaceDocuments,
    CMAKE_TOOLS_EXTENSION_ID,
    isBuildBeforeFlashEnabled,
    isBuildRunning,
    makeBuildSettings,
    findCmakeBuildDir,
    runPreFlashBuild
};
