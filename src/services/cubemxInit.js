"use strict";
// Workspace-scoped STM32CubeMX / CubeMX2 project initializer (`cubemx_init`).
// Strictly confined to the bound, trusted IDE workspace: uses IDE-configured tool paths, rejects
// path traversal/symlinks/non-empty targets, follows unified host fullAccess/confirmation policy,
// stages generation in an isolated temp directory, and publishes with COPYFILE_EXCL.
const fs = require("fs/promises");
const path = require("path");
const { constants } = require("fs");
const { failure, inside, installation, supportedPlatform } = require("./cubemxEnvironment");
const { installation: installation2, applicationBundle } = require("./cubemx2Environment");
const { parseIoc } = require("./cubemxProject");
const { runCubeMx } = require("./cubemxRunner");
const { validateStructuralIoc } = require("./cubemxCandidate");
const { startBackend, closeBackend, removeWorkingArea } = require("./cubemx2Backend");

const PROJECT_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MCU_NAME = /^STM32[A-Za-z0-9()_-]{4,40}$/;
const CPN_NAME = /^STM32[A-Z0-9]{4,32}$/;
const MAX_CONTENT_BYTES = 1024 * 1024;
const INIT_TIMEOUT_MS = 600000;

async function resolveTargetDirectory(workspaceRoot, rawDirectory) {
    const rootReal = await fs.realpath(workspaceRoot);
    const trimmed = rawDirectory === undefined ? "" : String(rawDirectory).trim();
    if (/[\0\r\n]/.test(trimmed)) {
        throw failure("PROJECT_INIT_INVALID", "Invalid directory path");
    }
    if (trimmed && path.isAbsolute(trimmed)) {
        throw failure("PATH_OUTSIDE_WORKSPACE", "directory must be a relative path inside the workspace");
    }
    const candidate = trimmed ? path.resolve(rootReal, trimmed) : rootReal;
    if (!inside(rootReal, candidate)) {
        throw failure("PATH_OUTSIDE_WORKSPACE", "directory must stay inside the workspace");
    }
    // Walk existing path segments to block symlink escapes before creation.
    const rel = path.relative(rootReal, candidate);
    let current = rootReal;
    if (rel) {
        for (const segment of rel.split(path.sep)) {
            current = path.join(current, segment);
            const stat = await fs.lstat(current).catch((err) => (err.code === "ENOENT" ? null : Promise.reject(err)));
            if (!stat) break;
            if (stat.isSymbolicLink()) {
                throw failure("PATH_OUTSIDE_WORKSPACE", "Target directory path must not traverse a symbolic link");
            }
            if (!stat.isDirectory()) {
                throw failure("PROJECT_INIT_INVALID", "Target path exists and is not a directory");
            }
        }
    }
    const existing = await fs.readdir(candidate).catch((err) => (err.code === "ENOENT" ? [] : Promise.reject(err)));
    if (existing.length > 0) {
        throw failure("PROJECT_NOT_EMPTY", "Target directory is not empty; choose a new or empty relative directory", {
            directory: trimmed || "."
        });
    }
    return { workspace: rootReal, directory: candidate };
}

/** @param {any} [params] */
function validateInitParams(params = {}) {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
        throw failure("PROJECT_INIT_INVALID", "cubemx_init parameters must be an object");
    }
    const name = typeof params.name === "string" ? params.name.trim() : "";
    if (!PROJECT_NAME.test(name)) {
        throw failure("PROJECT_INIT_INVALID", "Project name must match ^[A-Za-z][A-Za-z0-9_-]{0,63}$");
    }
    const modes = [params.cpn !== undefined, params.mcu !== undefined, params.content !== undefined].filter(Boolean);
    if (modes.length !== 1) {
        throw failure("PROJECT_INIT_INVALID", "Specify exactly one of cpn, mcu, or content");
    }
    if (params.cpn !== undefined && (typeof params.cpn !== "string" || !CPN_NAME.test(params.cpn))) {
        throw failure("PROJECT_INIT_INVALID", "Invalid STM32 CPN for CubeMX2 initialization");
    }
    if (params.mcu !== undefined && (typeof params.mcu !== "string" || !MCU_NAME.test(params.mcu))) {
        throw failure("PROJECT_INIT_INVALID", "Invalid STM32 MCU name for CubeMX initialization");
    }
    if (params.content !== undefined) {
        if (
            typeof params.content !== "string" ||
            !params.content.length ||
            Buffer.byteLength(params.content, "utf8") > MAX_CONTENT_BYTES
        ) {
            throw failure("PROJECT_INIT_INVALID", "content must be non-empty UTF-8 text under 1 MiB");
        }
        const parsed = parseIoc(params.content);
        validateStructuralIoc(parsed);
    }
    return {
        name,
        directory: params.directory,
        cpn: params.cpn,
        mcu: params.mcu,
        content: params.content,
        confirmationId: params.confirmationId
    };
}

async function copyTreeExclusive(sourceDir, targetDir) {
    let count = 0;
    await fs.mkdir(targetDir, { recursive: true });
    const walk = async (src, dst) => {
        const entries = await fs.readdir(src, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isSymbolicLink()) {
                throw failure("CUBEMX_OUTPUT_INVALID", "Generated output contains a symbolic link");
            }
            const srcPath = path.join(src, entry.name);
            const dstPath = path.join(dst, entry.name);
            if (entry.isDirectory()) {
                await fs.mkdir(dstPath, { recursive: true });
                await walk(srcPath, dstPath);
            } else if (entry.isFile()) {
                await fs.copyFile(srcPath, dstPath, constants.COPYFILE_EXCL);
                count++;
            }
        }
    };
    await walk(sourceDir, targetDir);
    return count;
}

function withCubeMx2Hint(error, mcu, config) {
    if (!error || typeof error !== "object" || !mcu || !config?.cubemx2Path) return error;
    const hint = `Classic STM32CubeMX could not initialize MCU "${mcu}". Newer families (such as STM32C5) are supported only by STM32CubeMX2 — retry cubemx_init with cpn="${mcu}" instead of mcu.`;
    const existing = Array.isArray(error.suggestedActions) ? error.suggestedActions : [];
    error.suggestedActions = [hint, ...existing.filter((item) => item !== hint)];
    error.details = {
        ...(error.details && typeof error.details === "object" ? error.details : {}),
        hint
    };
    return error;
}

async function runClassicInit(service, stage, { name, mcu, content }, config, signal) {
    const platform = service.options.platform || process.platform;
    if (!supportedPlatform(platform)) {
        throw failure("CUBEMX_PLATFORM_UNSUPPORTED", "CubeMX initialization supports Windows and Linux");
    }
    if (!config.cubemxPath) {
        throw failure("PROJECT_TOOL_REQUIRED", "Configure emberprobe.cubemxPath in IDE settings first");
    }
    const tool = await (service.options.installation || installation)(config.cubemxPath, { platform });
    const projectDir = path.join(stage, name);
    await fs.mkdir(projectDir, { recursive: true });
    const iocName = `${name}.ioc`;
    const iocFile = path.join(projectDir, iocName);
    const run = service.options.run || runCubeMx;
    const retain = (exit) => service.stageExits.set(stage, exit);
    let warnings = [];
    if (content !== undefined) {
        await fs.writeFile(iocFile, content, "utf8");
    } else {
        let created;
        try {
            created = await run(tool, projectDir, iocName, {
                createMcu: mcu,
                signal,
                logPath: path.join(stage, "init-create.log"),
                timeoutMs: INIT_TIMEOUT_MS,
                stage: "init",
                spawn: service.options.spawn,
                onExitUnconfirmed: retain
            });
        } catch (error) {
            throw withCubeMx2Hint(error, mcu, config);
        }
        if (Array.isArray(created?.warnings)) warnings = warnings.concat(created.warnings);
        const stat = await fs.lstat(iocFile).catch(() => null);
        if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > MAX_CONTENT_BYTES) {
            throw withCubeMx2Hint(failure("CUBEMX_OUTPUT_MISSING", `CubeMX did not produce ${iocName}`), mcu, config);
        }
        const saved = await fs.readFile(iocFile, "utf8");
        const values = parseIoc(saved);
        validateStructuralIoc(values);
        if (
            values["Mcu.Name"] !== mcu ||
            values["ProjectManager.ProjectName"] !== name ||
            values["ProjectManager.TargetToolchain"] !== "CMake"
        ) {
            throw failure(
                "CUBEMX_IOC_INVALID",
                "Saved MCU, project name or CMake toolchain does not match the requested project"
            );
        }
    }
    const result = await run(tool, projectDir, iocName, {
        signal,
        logPath: path.join(stage, "init.log"),
        timeoutMs: INIT_TIMEOUT_MS,
        stage: "generating",
        spawn: service.options.spawn,
        onExitUnconfirmed: retain
    });
    if (Array.isArray(result?.warnings)) warnings = warnings.concat(result.warnings);
    const hasIoc = await fs
        .stat(iocFile)
        .then((st) => st.isFile())
        .catch(() => false);
    if (!hasIoc) {
        throw failure("CUBEMX_OUTPUT_MISSING", `CubeMX did not produce ${iocName}`);
    }
    return { generator: "cubemx", projectDir, iocName, warnings };
}

async function runCubeMx2Init(service, stage, { name, cpn }, config, signal) {
    const platform = service.options.platform || process.platform;
    if (!supportedPlatform(platform)) {
        throw failure("CUBEMX2_PLATFORM_UNSUPPORTED", "CubeMX2 initialization supports Windows and Linux");
    }
    if (!config.cubemx2Path) {
        throw failure("PROJECT_TOOL_REQUIRED", "Configure emberprobe.cubemx2Path in IDE settings first");
    }
    const cubemx2Opts = service.options.cubemx2 || {};
    const tool = await (cubemx2Opts.installation || installation2)(config.cubemx2Path, { platform });
    const bundle = await (cubemx2Opts.applicationBundle || applicationBundle)(tool, undefined, { platform });
    const projectDir = path.join(stage, name);
    await fs.mkdir(projectDir, { recursive: true });
    const areas = [];
    const cleanupAreas = async () => {
        for (const [reported, id] of areas) await removeWorkingArea(reported, id).catch(() => false);
    };
    const retain = (exit) => service.stageExits.set(stage, exit.then(cleanupAreas));
    const backend = await (cubemx2Opts.startBackend || startBackend)(bundle, {
        userDataDir: path.join(stage, "backend-user-data"),
        logPath: path.join(stage, "init2.log"),
        signal,
        platform,
        onExitUnconfirmed: retain
    });
    let closed = false;
    try {
        await backend.run(
            [
                "project",
                "create-from-mcu",
                `--cpn=${cpn}`,
                `--project-name=${name}`,
                `--project-location=${projectDir}`
            ],
            { timeoutMs: INIT_TIMEOUT_MS, signal }
        );
        let iocFile = "";
        let iocName = "";
        for (const dir of [projectDir, path.join(projectDir, name)]) {
            const entries = await fs.readdir(dir).catch(() => []);
            const found = entries.find((entry) => entry.toLowerCase().endsWith(".ioc2"));
            if (!found) continue;
            const candidate = path.join(dir, found);
            const stat = await fs.lstat(candidate).catch(() => null);
            if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) continue;
            iocFile = candidate;
            iocName = found;
            break;
        }
        if (!iocFile) throw failure("CUBEMX_OUTPUT_MISSING", `CubeMX2 did not produce ${name}.ioc2`);
        const project2 = require("./cubemx2Project");
        const parsed = project2.parseIoc2(await fs.readFile(iocFile, "utf8"));
        const summary = project2.summarize(parsed, iocFile);
        const projects = await backend
            .run(["project", "get-sw-project-list"], { project: iocFile, timeoutMs: 120000, signal })
            .catch(() => []);
        if (Array.isArray(projects)) {
            const reported = projects.find((item) => typeof item?.path === "string");
            if (reported) areas.push([reported.path, parsed.description.workingAreaId]);
        }
        const { format, target } = await service.cubemx2._exportTarget(backend, iocFile, summary);
        const outputDir = path.join(stage, "output");
        await fs.mkdir(outputDir, { recursive: true });
        await backend.run(
            [
                "ide-project",
                "generate",
                `--format=${format}`,
                `--build-target=${target}`,
                `--destination=${outputDir}`,
                "--source=include-packs-from-local"
            ],
            { project: iocFile, timeoutMs: INIT_TIMEOUT_MS, signal }
        );
        const stagedIoc = path.join(outputDir, iocName);
        if (!(await fs.lstat(stagedIoc).catch(() => null))) {
            await fs.copyFile(iocFile, stagedIoc, constants.COPYFILE_EXCL);
        }
        const stagedText = await fs.readFile(stagedIoc, "utf8");
        const sanitized = project2.sanitizeStagedOutputPath(stagedText, stage);
        if (sanitized !== stagedText) {
            project2.parseIoc2(sanitized);
            await fs.writeFile(stagedIoc, sanitized, "utf8");
        }
        return {
            generator: "cubemx2",
            projectDir: outputDir,
            iocName,
            warnings: []
        };
    } finally {
        closed = await closeBackend(backend, retain);
        if (closed) await cleanupAreas();
    }
}

async function initWorkspaceProject(service, params = {}, context = null) {
    let validated;
    try {
        validated = validateInitParams(params);
    } catch (error) {
        if (error && typeof error === "object" && !error.stage) error.stage = "validation";
        throw error;
    }
    const roots = service.options.roots?.() || [];
    if (!roots.length) {
        throw Object.assign(
            failure("NO_WORKSPACE", "Open a trusted workspace folder before initializing a CubeMX project"),
            { stage: "preflight" }
        );
    }
    let workspace;
    let directory;
    try {
        ({ workspace, directory } = await resolveTargetDirectory(roots[0], validated.directory));
    } catch (error) {
        if (error && typeof error === "object" && !error.stage) error.stage = "preflight";
        throw error;
    }
    const config = service.options.config?.() || {};
    const generator = validated.cpn ? "cubemx2" : "cubemx";

    // Pre-check required tool before issuing a confirmation token.
    if (generator === "cubemx2" && !config.cubemx2Path && !service.options.initRunner) {
        throw Object.assign(
            failure("PROJECT_TOOL_REQUIRED", "Configure emberprobe.cubemx2Path in IDE settings first"),
            { stage: "preflight" }
        );
    }
    if (generator === "cubemx" && !config.cubemxPath && !service.options.initRunner) {
        throw withCubeMx2Hint(
            Object.assign(failure("PROJECT_TOOL_REQUIRED", "Configure emberprobe.cubemxPath in IDE settings first"), {
                stage: "preflight"
            }),
            validated.mcu,
            config
        );
    }

    const plan = {
        identity: {
            kind: "cubemx.init",
            workspace,
            directory,
            name: validated.name,
            generator,
            target: validated.cpn || validated.mcu || "custom"
        },
        trust: null,
        ioc: path.join(directory, `${validated.name}.${generator === "cubemx2" ? "ioc2" : "ioc"}`),
        root: directory,
        changes: [],
        tool: { executable: generator === "cubemx2" ? config.cubemx2Path || "" : config.cubemxPath || "" }
    };

    const auth = service.authorization;
    if (validated.confirmationId === undefined) {
        const req = auth.request(plan);
        if (req.confirmationRequired) {
            return {
                ...req,
                choices: ["once", "deny"],
                question: `Initialize ${generator} project "${validated.name}" into ${path.relative(workspace, directory) || "."}?`,
                preview: {
                    action: "cubemx_init",
                    generator,
                    name: validated.name,
                    directory: path.relative(workspace, directory) || ".",
                    ...(validated.cpn ? { cpn: validated.cpn } : {}),
                    ...(validated.mcu ? { mcu: validated.mcu } : {})
                }
            };
        }
    }
    const mode = !validated.confirmationId && auth.fullAccess() ? "full" : "once";
    auth.authorize(plan, validated.confirmationId, false);

    const controller = new AbortController();
    const offAbort = context?.onAbort?.(() => controller.abort());
    const stage = await service._createStage("init");
    try {
        const stagedResult = service.options.initRunner
            ? await service.options.initRunner(
                  { stage, ...validated, generator, workspace, directory },
                  controller.signal
              )
            : generator === "cubemx2"
              ? await runCubeMx2Init(service, stage, validated, config, controller.signal)
              : await runClassicInit(service, stage, validated, config, controller.signal);

        // Re-verify empty directory and containment immediately before publishing.
        await resolveTargetDirectory(workspace, validated.directory);
        const filesCount = await copyTreeExclusive(stagedResult.projectDir, directory);
        const iocPath = path.join(directory, stagedResult.iocName);
        return {
            initialized: true,
            generated: true,
            generator: stagedResult.generator || generator,
            directory,
            iocPath,
            filesCount,
            warningCount: (stagedResult.warnings || []).length,
            authorization: { mode }
        };
    } catch (error) {
        if (error && typeof error === "object" && !error.stage) error.stage = "execute";
        throw error;
    } finally {
        offAbort?.();
        await service._releaseStage(stage);
    }
}

module.exports = { initWorkspaceProject, resolveTargetDirectory, validateInitParams };
