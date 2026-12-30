"use strict";

const fs = require("node:fs");
const path = require("node:path");

// A Ninja output path is an exact target, even when the CMake target has a different name.
// Never guess another profile or silently build the default target.
function buildPlan(workspace, elfPath) {
    if (!workspace || !elfPath || !path.isAbsolute(elfPath)) throw new Error("Select an ELF in a CMake build tree");
    const root = fs.realpathSync(workspace);
    const elf = fs.realpathSync(elfPath);
    const relative = path.relative(root, elf);
    if (path.isAbsolute(relative) || relative.split(path.sep)[0] === ".." || !fs.statSync(elf).isFile()) {
        throw new Error("The selected ELF must be inside the project");
    }
    let dir = path.dirname(elf);
    for (;;) {
        const cache = path.join(dir, "CMakeCache.txt");
        if (fs.existsSync(cache)) {
            if (!/^CMAKE_GENERATOR:INTERNAL=Ninja\r?$/m.test(fs.readFileSync(cache, "utf8"))) {
                throw new Error("Building before flash requires a single-configuration Ninja profile");
            }
            const target = path.relative(dir, elf).split(path.sep).join("/");
            if (/^-|[\r\n]/.test(target)) throw new Error("Invalid Ninja output path");
            return { buildDir: dir, target };
        }
        if (dir === root || dir === path.dirname(dir)) break;
        dir = path.dirname(dir);
    }
    throw new Error("No CMake cache for the selected ELF");
}

async function buildBeforeFlash(rpc, workspace, elfPath) {
    const plan = buildPlan(workspace, elfPath);
    const result = await rpc.request("cmake.build", plan, 630000);
    if (result?.exitCode === null) return null;
    if (!Number.isInteger(result?.exitCode)) throw new Error("Missing CMake exit status");
    if (result.exitCode === 0) {
        const current = buildPlan(workspace, elfPath);
        if (plan.buildDir !== current.buildDir || plan.target !== current.target)
            throw new Error("ELF changed location");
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
