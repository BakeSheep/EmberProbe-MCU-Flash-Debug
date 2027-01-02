"use strict";

const fs = require("node:fs");
const path = require("node:path");

function coded(code, message, fallbackToCli = false) {
    return Object.assign(new Error(message), { code, ...(fallbackToCli ? { fallbackToCli: true } : {}) });
}

// A Ninja output path is an exact target, even when the CMake target has a different name.
// Never guess another profile or silently build the default target.
function buildPlan(workspace, elfPath) {
    if (!workspace || !elfPath || !path.isAbsolute(elfPath))
        throw coded("flash.buildDirNotFound", "Select an ELF in a CMake build tree");
    const root = fs.realpathSync(workspace);
    const elf = fs.realpathSync(elfPath);
    const relative = path.relative(root, elf);
    if (path.isAbsolute(relative) || relative.split(path.sep)[0] === ".." || !fs.statSync(elf).isFile()) {
        throw coded("PATH_OUTSIDE_WORKSPACE", "The selected ELF must be inside the project");
    }
    let dir = path.dirname(elf);
    for (;;) {
        const cache = path.join(dir, "CMakeCache.txt");
        if (fs.existsSync(cache)) {
            if (!/^CMAKE_GENERATOR:INTERNAL=Ninja\r?$/m.test(fs.readFileSync(cache, "utf8"))) {
                throw coded("flash.buildFailed", "Building before flash requires a single-configuration Ninja profile");
            }
            const target = path.relative(dir, elf).split(path.sep).join("/");
            if (/^-|[\r\n]/.test(target)) throw coded("INVALID_PARAMS", "Invalid Ninja output path");
            return { buildDir: dir, target };
        }
        if (dir === root || dir === path.dirname(dir)) break;
        dir = path.dirname(dir);
    }
    throw coded("flash.buildDirNotFound", "No CMake cache for the selected ELF");
}

async function buildBeforeFlash(rpc, workspace, elfPath, options = {}) {
    const projectRoot = options?.projectRoot;
    if (projectRoot && workspace && path.resolve(projectRoot) !== path.resolve(workspace)) {
        throw coded("flash.buildDirNotFound", "Build directory differs from workspace root", true);
    }
    const plan = buildPlan(workspace, elfPath);
    const context = options?.context;
    if (context?.aborted) return null;
    let offAbort;
    let result;
    try {
        const rpcPromise = rpc.request("cmake.build", plan, 630000);
        if (typeof context?.onAbort === "function") {
            let resolveAbort;
            const abortPromise = new Promise((resolve) => {
                resolveAbort = resolve;
            });
            offAbort = context.onAbort(() => resolveAbort(null));
            rpcPromise.catch(() => {});
            result = await Promise.race([rpcPromise, abortPromise]);
        } else {
            result = await rpcPromise;
        }
    } finally {
        offAbort?.();
    }
    if (context?.aborted || result?.exitCode === null) return null;
    if (!Number.isInteger(result?.exitCode)) throw coded("flash.buildFailed", "Missing CMake exit status");
    if (result.exitCode === 0) {
        const current = buildPlan(workspace, elfPath);
        if (plan.buildDir !== current.buildDir || plan.target !== current.target)
            throw coded("flash.buildFailed", "ELF changed location");
    }
    return {
        exitCode: result.exitCode,
        stage: typeof result.stage === "string" ? result.stage : "build",
        buildDir: plan.buildDir,
        ...(typeof result.diagnosticTail === "string" && result.diagnosticTail
            ? { diagnosticTail: result.diagnosticTail }
            : {})
    };
}

module.exports = { buildBeforeFlash, buildPlan };
