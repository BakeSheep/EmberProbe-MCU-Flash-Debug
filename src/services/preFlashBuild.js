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

async function saveWorkspaceDocuments(vscode, workspaceRoot) {
    const workspace = vscode?.workspace;
    if (!workspace) return;
    if (typeof workspace.saveWorkspaceDocuments === "function") {
        const ok = await workspace.saveWorkspaceDocuments(workspaceRoot);
        if (ok === false) {
            throw createBuildError("flash.saveFailed", "Could not save all files before building", undefined, {
                stage: "save"
            });
        }
        return;
    }
    if (Array.isArray(workspace.textDocuments) && workspaceRoot) {
        const rootReal = canonicalOrResolved(workspaceRoot);
        for (const doc of workspace.textDocuments) {
            if (!doc?.isDirty) continue;
            if (doc.isUntitled) {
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
        }
        return;
    }
    if ((await workspace.saveAll?.(false)) === false) {
        throw createBuildError("flash.saveFailed", "Could not save all files before building", undefined, {
            stage: "save"
        });
    }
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
    workspaceRoot = "",
    stage = "build",
    preset = undefined,
    spawnFn,
    executable = "cmake",
    cancelSignal = undefined,
    context = undefined,
    args = ["--build", buildDir]
}) {
    const acquired = vscode?.window?.createTerminal && runner?.acquireTerminal ? runner.acquireTerminal(vscode) : null;
    const writeEmitter = acquired?.writeEmitter || null;
    const signal = cancelSignal || acquired?.signal;
    const tail = createTailBuffer(TAIL_MAX_BYTES, workspaceRoot || buildDir);
    if (acquired?.terminal) acquired.terminal.show(true);
    if (acquired && !acquired.created) writeEmitter?.fire("\r\n");
    writeTerminalLine(writeEmitter, `\x1b[1;36mEmberProbe CMake Build\x1b[0m\r\n`);
    writeTerminalLine(
        writeEmitter,
        `cmake ${args.map((arg) => (arg.startsWith("--") ? arg : JSON.stringify(arg))).join(" ")}\r\n`
    );

    return new Promise((resolve, reject) => {
        const meta = (exitCode) => ({
            stage,
            buildDir,
            ...(preset ? { preset } : {}),
            ...(exitCode !== undefined ? { exitCode } : {}),
            ...(tail.text() ? { diagnosticTail: tail.text() } : {})
        });
        if (signal?.aborted || context?.aborted) {
            reject(createBuildError("flash.buildCancelled", "CMake build cancelled", undefined, meta()));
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
            finishError(createBuildError("flash.buildCancelled", "CMake build cancelled", undefined, meta()));
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        off = context?.onAbort?.(onAbort);
        if (settled) return;

        try {
            child = spawnFn(executable, args, { cwd: buildDir, shell: false });
        } catch (error) {
            if (error?.code === "ENOENT") {
                finishError(
                    createBuildError("flash.buildCommandMissing", "cmake command not found", undefined, meta())
                );
            } else {
                finishError(error);
            }
            return;
        }

        const onChunk = (chunk) => {
            tail.push(chunk);
            writeTerminalLine(writeEmitter, chunk.toString("utf8"));
        };
        child.stdout?.on("data", onChunk);
        child.stderr?.on("data", onChunk);
        child.once("error", (error) => {
            if (error?.code === "ENOENT") {
                finishError(
                    createBuildError("flash.buildCommandMissing", "cmake command not found", undefined, meta())
                );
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
                reject(createBuildError("flash.buildCancelled", "CMake build cancelled", undefined, meta()));
                return;
            }
            if (code !== 0) {
                writeTerminalLine(writeEmitter, `\r\n\x1b[1;31m✗ CMake build failed (exit code ${code})\x1b[0m\r\n`);
                reject(
                    createBuildError(
                        "flash.buildFailed",
                        `CMake build failed (exit code ${code})`,
                        { code },
                        meta(code)
                    )
                );
                return;
            }
            writeTerminalLine(writeEmitter, `\r\n\x1b[1;32m✓ CMake build succeeded\x1b[0m\r\n`);
            const diagnosticTail = tail.text();
            resolve({
                tool: "cmake-cli",
                stage,
                buildDir,
                ...(preset ? { preset } : {}),
                exitCode: 0,
                code: 0,
                ...(diagnosticTail ? { diagnosticTail } : {})
            });
        });
    });
}

const CMAKE_PRESET_FILES = Object.freeze(["CMakePresets.json", "CMakeUserPresets.json"]);
const MAX_PRESETS_FILE_BYTES = 512 * 1024;
const MAX_REPORTED_PRESETS = 20;

function readCmakePresets(workspaceRoot, deps = {}) {
    if (!workspaceRoot) return [];
    const existsSync = deps.existsSync || fs.existsSync;
    const readFileSync = deps.readFileSync || fs.readFileSync;
    const statSync = deps.statSync || fs.statSync;
    const configure = new Set();
    const build = new Set();
    for (const fileName of CMAKE_PRESET_FILES) {
        const filePath = path.join(workspaceRoot, fileName);
        if (!existsSync(filePath)) continue;
        let parsed;
        try {
            if (!deps.readFileSync && statSync(filePath).size > MAX_PRESETS_FILE_BYTES) continue;
            parsed = JSON.parse(readFileSync(filePath, "utf8"));
        } catch {
            continue;
        }
        for (const entry of Array.isArray(parsed?.configurePresets) ? parsed.configurePresets : []) {
            if (entry && entry.hidden !== true && validCmakePreset(entry.name)) configure.add(entry.name);
        }
        for (const entry of Array.isArray(parsed?.buildPresets) ? parsed.buildPresets : []) {
            if (entry && entry.hidden !== true && validCmakePreset(entry.name)) build.add(entry.name);
        }
    }
    const both = [...configure].filter((name) => build.has(name));
    const list = both.length ? both : [...configure];
    return list.slice(0, MAX_REPORTED_PRESETS);
}

/**
 * @param {{ host?: any, vscode?: any, elfPath?: string, context?:any, projectRoot?:string, preset?:string, assertCurrent?:()=>void, deps?: { existsSync?: typeof fs.existsSync, readFileSync?: typeof fs.readFileSync, statSync?: typeof fs.statSync, findCmakeBuildDir?: typeof findCmakeBuildDir, spawn?: typeof spawn } }} options
 */
async function runPreFlashBuild({ host, vscode, elfPath, context, projectRoot, preset, assertCurrent, deps = {} }) {
    if (vscode?.workspace?.isTrusted === false) {
        throw createBuildError("flash.buildUntrusted", "Workspace is not trusted");
    }
    if (isBuildRunning(host)) {
        throw createBuildError("flash.buildBusy", "A build is already running");
    }
    if (host) activeBuilds.set(host, true);
    const workspaceRoot = vscode?.workspace?.workspaceFolders?.[0]?.uri?.fsPath || "";
    try {
        await saveWorkspaceDocuments(vscode, workspaceRoot);

        assertCurrent?.();
        if (preset !== undefined) {
            const root = projectRoot || workspaceRoot;
            const cli = {
                vscode,
                context,
                runner: host?._flashService?.runner,
                buildDir: root,
                workspaceRoot: root,
                spawnFn: deps.spawn || spawn
            };
            return await runCmakePreset(cli, preset, assertCurrent);
        }
        const cmakeTools = vscode?.extensions?.getExtension?.(CMAKE_TOOLS_EXTENSION_ID);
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
                const usedCmakeToolsCommand = !vscode.workspace.buildBeforeFlash;
                const availablePresets =
                    usedCmakeToolsCommand && !diagnosticTail ? readCmakePresets(workspaceRoot, deps) : [];
                const fallbackDiagnostic =
                    usedCmakeToolsCommand && !diagnosticTail
                        ? exitCode === -1
                            ? availablePresets.length
                                ? `VS Code CMake Tools returned exit code -1 without build output (usually no active kit or CMake preset). Pass an explicit preset to project_build (available: ${availablePresets.join(", ")}), or select a preset in CMake Tools.`
                                : "VS Code CMake Tools returned exit code -1 without build output (usually no active kit or CMake preset, or CMake configure has not run). Select a kit/preset in CMake Tools or pass preset to project_build."
                            : `VS Code CMake Tools build failed with exit code ${exitCode} without returning compiler output.${
                                  availablePresets.length
                                      ? ` Re-run project_build with an explicit preset (${availablePresets.join(", ")}) for CLI diagnostics.`
                                      : " Check the IDE CMake output panel or pass an explicit preset to project_build."
                              }`
                        : undefined;
                const effectiveTail = diagnosticTail || fallbackDiagnostic;
                throw createBuildError(
                    "flash.buildFailed",
                    `CMake build failed (exit code ${exitCode})`,
                    { code: exitCode },
                    {
                        ...(usedCmakeToolsCommand ? { tool: "cmake-tools" } : {}),
                        stage,
                        exitCode,
                        ...(buildDir ? { buildDir } : {}),
                        ...(availablePresets.length ? { availablePresets } : {}),
                        ...(effectiveTail ? { diagnosticTail: effectiveTail } : {})
                    }
                );
            }
        }

        const effectiveFolders = projectRoot
            ? [{ uri: { fsPath: projectRoot } }, ...(vscode?.workspace?.workspaceFolders || [])]
            : vscode?.workspace?.workspaceFolders || [];
        const buildDir = (deps.findCmakeBuildDir || findCmakeBuildDir)(elfPath, effectiveFolders, deps);
        if (!buildDir) {
            throw createBuildError("flash.buildDirNotFound", "No CMakeCache.txt found", undefined, {
                stage: "configure"
            });
        }
        return await runCmakeCliBuild({
            vscode,
            context,
            runner: host?._flashService?.runner,
            buildDir,
            workspaceRoot,
            stage: "build",
            spawnFn: deps.spawn || spawn
        });
    } finally {
        if (host) activeBuilds.delete(host);
    }
}

// Both tool and directory come from the approved IDE or bootstrap plan.
async function runCmakePreset(cli, preset, assertCurrent) {
    if (!validCmakePreset(preset)) throw Object.assign(new Error("Invalid CMake preset"), { code: "INVALID_PARAMS" });
    await runCmakeCliBuild({ ...cli, stage: "configure", preset, args: ["--preset", preset] });
    assertCurrent?.();
    const built = await runCmakeCliBuild({ ...cli, stage: "build", preset, args: ["--build", "--preset", preset] });
    return {
        tool: "cmake-cli",
        stage: "build",
        preset,
        buildDir: cli.buildDir,
        exitCode: 0,
        code: 0,
        ...(built.diagnosticTail ? { diagnosticTail: built.diagnosticTail } : {})
    };
}

module.exports = {
    CMAKE_PRESET,
    TAIL_MAX_BYTES,
    validCmakePreset,
    readCmakePresets,
    sanitizeBuildTail,
    saveWorkspaceDocuments,
    runCmakePreset,
    CMAKE_TOOLS_EXTENSION_ID,
    isBuildBeforeFlashEnabled,
    isBuildRunning,
    findCmakeBuildDir,
    runPreFlashBuild
};
