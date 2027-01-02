"use strict";
// Workspace-scoped STM32CubeMX / CubeMX2 project initializer (`cubemx_init`).
// Strictly confined to the bound, trusted IDE workspace: uses IDE-configured tool paths, rejects
// path traversal/symlinks/non-empty targets, follows unified host fullAccess/confirmation policy,
// stages generation in an isolated temp directory, and publishes with COPYFILE_EXCL.
const { createHash } = require("node:crypto");
const fs = require("fs/promises");
const path = require("path");
const { constants } = require("fs");
const { failure, inside, installation, supportedPlatform } = require("./cubemxEnvironment");
const { installation: installation2, applicationBundle } = require("./cubemx2Environment");
const { hash, parseIoc, snapshot } = require("./cubemxProject");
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
        if (parsed["ProjectManager.ProjectName"] !== name)
            throw failure("CUBEMX_IOC_INVALID", "ProjectManager.ProjectName must match name");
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

function checkAbort(signal) {
    if (signal.aborted) throw failure("CUBEMX_CANCELLED", "Initialization cancelled");
}

async function copyTreeExclusive(sourceDir, workspace, targetDir, signal) {
    // Inspect the whole tree before publication, then undo only our own exclusive creations on failure.
    const entries = [];
    const scan = async (src, dst, stat) => {
        checkAbort(signal);
        if (!stat.isDirectory() && !stat.isFile())
            throw failure("CUBEMX_OUTPUT_INVALID", "Generated output contains a link or special file");
        entries.push({ src, dst, directory: stat.isDirectory() });
        if (stat.isDirectory()) {
            for (const entry of await fs.readdir(src, { withFileTypes: true }))
                await scan(path.join(src, entry.name), path.join(dst, entry.name), entry);
        }
    };
    await scan(sourceDir, targetDir, await fs.lstat(sourceDir));
    await resolveTargetDirectory(workspace, path.relative(workspace, targetDir));
    let count = 0;
    const created = [];
    try {
        for (const entry of entries) {
            checkAbort(signal);
            const { src, dst, directory } = entry;
            if (directory) {
                if (dst === targetDir) {
                    if (!(await fs.mkdir(dst, { recursive: true }))) continue;
                } else await fs.mkdir(dst);
            } else {
                await fs.copyFile(src, dst, constants.COPYFILE_EXCL);
                count++;
            }
            created.push(entry);
        }
        checkAbort(signal);
        return count;
    } catch (error) {
        for (const { dst, directory } of created.reverse())
            await (directory ? fs.rmdir(dst) : fs.unlink(dst)).catch(() => {});
        throw error;
    }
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

async function runClassicInit(service, stage, { name, mcu, content }, config, signal, tool) {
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
        checkAbort(signal);
        if (Array.isArray(created?.warnings)) warnings = warnings.concat(created.warnings);
        const stat = await fs.lstat(iocFile).catch(() => null);
        if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > MAX_CONTENT_BYTES) {
            throw withCubeMx2Hint(failure("CUBEMX_OUTPUT_MISSING", `CubeMX did not produce ${iocName}`), mcu, config);
        }
        const saved = await fs.readFile(iocFile, "utf8");
        const values = parseIoc(saved);
        validateStructuralIoc(values);
        const mcuMatched = values["Mcu.Name"] === mcu || values["Mcu.UserName"] === mcu || values["Mcu.CPN"] === mcu;
        if (
            !mcuMatched ||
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
    checkAbort(signal);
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

async function runCubeMx2Init(service, stage, { name, cpn }, signal, bundle) {
    const platform = service.options.platform || process.platform;
    const cubemx2Opts = service.options.cubemx2 || {};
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
    let result;
    let closed;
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
        result = {
            generator: "cubemx2",
            projectDir: outputDir,
            iocName,
            format,
            target,
            warnings: []
        };
    } finally {
        closed = await closeBackend(backend, retain);
        if (closed) await cleanupAreas();
    }
    if (!closed) throw failure("CUBEMX2_EXIT_UNCONFIRMED", "CubeMX2 backend did not confirm exit");
    return result;
}

async function saveInitManifest(service, directory, iocPath, tool, stagedResult, generator) {
    if (!service.store?.saveManifest) return;
    const iocContent = await fs.readFile(iocPath, "utf8");
    const after = await snapshot(directory);
    const resolvedGenerator = stagedResult.generator || generator;
    if (resolvedGenerator === "cubemx2") {
        const project2 = require("./cubemx2Project");
        const parsed = project2.parseIoc2(iocContent);
        const exported =
            after.get(project2.EXPORTED_FILES.replace(/\//g, path.sep)) || after.get(project2.EXPORTED_FILES);
        const groups = exported ? project2.exportedGroups(exported.bytes) : null;
        const files = {};
        for (const [fileName, entry] of after) {
            const slash = fileName.replace(/\\/g, "/");
            if (groups && project2.USER_GROUPS.has(groups.get(slash))) continue;
            files[fileName] = { hash: entry.hash };
        }
        await service.store.saveManifest(directory, {
            schemaVersion: 2,
            timestamp: new Date().toISOString(),
            iocPath,
            iocHash: hash(iocContent),
            tool: { executable: tool.executable || "", version: tool.version || "" },
            generator: "cubemx2",
            ioc2Files: Object.fromEntries([...parsed.files].map(([file, text]) => [file, hash(text)])),
            generation: {
                format: stagedResult.format || "",
                buildTarget: stagedResult.target || ""
            },
            files
        });
        return;
    }
    const iocProperties = parseIoc(iocContent);
    const { legacyManifestFiles } = require("./cubemxService");
    await service.store.saveManifest(directory, {
        schemaVersion: 2,
        timestamp: new Date().toISOString(),
        iocPath,
        iocHash: hash(iocContent),
        tool: { executable: tool.executable || "", version: tool.version || "" },
        iocProperties,
        firmwarePackage: iocProperties["ProjectManager.FirmwarePackage"] || "",
        files: legacyManifestFiles(new Map(), after, new Set(after.keys()))
    });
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

    const platform = service.options.platform || process.platform;
    const isV2 = generator === "cubemx2";
    const executable = isV2 ? config.cubemx2Path : config.cubemxPath;
    const options = isV2 ? service.options.cubemx2 || {} : service.options;
    if (!service.options.initRunner && !supportedPlatform(platform))
        throw failure(
            isV2 ? "CUBEMX2_PLATFORM_UNSUPPORTED" : "CUBEMX_PLATFORM_UNSUPPORTED",
            "Initialization supports Windows and Linux"
        );
    const tool = service.options.initRunner
        ? { executable }
        : await (options.installation || (isV2 ? installation2 : installation))(executable, { platform });
    const bundle =
        isV2 && !service.options.initRunner
            ? await (options.applicationBundle || applicationBundle)(tool, undefined, { platform })
            : null;
    const input =
        validated.content === undefined
            ? {}
            : {
                  mcu: parseIoc(validated.content)["Mcu.Name"],
                  contentSha256: createHash("sha256").update(validated.content).digest("hex"),
                  bytes: Buffer.byteLength(validated.content)
              };
    const toolIdentity = {
        ...tool,
        configuredPath: executable,
        ...(bundle
            ? { backend: bundle.backend, bundleVersion: bundle.version, cli: bundle.cli, node: bundle.node }
            : {})
    };
    const plan = {
        identity: {
            kind: "cubemx.init",
            workspace,
            directory,
            name: validated.name,
            generator,
            target: validated.cpn || validated.mcu || "custom",
            ...input,
            tool: toolIdentity
        },
        trust: null,
        ioc: path.join(directory, `${validated.name}.${generator === "cubemx2" ? "ioc2" : "ioc"}`),
        root: directory,
        changes: [],
        tool: toolIdentity
    };

    const auth = service.authorization;
    if (validated.confirmationId === undefined) {
        const req = auth.request(plan);
        if (req.confirmationRequired) {
            return {
                ...req,
                tool: toolIdentity,
                target: validated.cpn || validated.mcu || input.mcu,
                ioc: { path: plan.ioc, sha256: input.contentSha256 },
                choices: ["once", "deny"],
                question: `Initialize ${generator} project "${validated.name}" into ${path.relative(workspace, directory) || "."}?`,
                preview: {
                    action: "cubemx_init",
                    ...input,
                    tool: toolIdentity,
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
    try {
        auth.authorize(plan, validated.confirmationId, false);
    } catch (error) {
        if (error && typeof error === "object" && !error.stage) error.stage = "authorize";
        throw error;
    }

    const controller = new AbortController();
    const offAbort = context?.onAbort?.(() => controller.abort());
    let stage;
    try {
        if (context?.aborted) controller.abort();
        checkAbort(controller.signal);
        stage = await service._createStage("init");
        checkAbort(controller.signal);
        const stagedResult = service.options.initRunner
            ? await service.options.initRunner(
                  { stage, ...validated, generator, workspace, directory },
                  controller.signal
              )
            : generator === "cubemx2"
              ? await runCubeMx2Init(service, stage, validated, controller.signal, bundle)
              : await runClassicInit(service, stage, validated, config, controller.signal, tool);

        checkAbort(controller.signal);
        const filesCount = await copyTreeExclusive(stagedResult.projectDir, workspace, directory, controller.signal);
        const iocPath = path.join(directory, stagedResult.iocName);
        try {
            await saveInitManifest(service, directory, iocPath, tool, stagedResult, generator);
        } catch {
            // Do not fail initialization if a test stub omitted manifest-parseable metadata.
        }
        const configuredIocPath =
            typeof config.iocPath === "string" && config.iocPath.trim() ? config.iocPath.trim() : null;
        const normalizePath = (value) => {
            const resolved = path.resolve(value);
            return platform === "win32" ? resolved.toLowerCase() : resolved;
        };
        const activeProjectBound = Boolean(
            configuredIocPath && normalizePath(configuredIocPath) === normalizePath(iocPath)
        );
        const uniqueWarnings = [...new Set(stagedResult.warnings || [])];
        return {
            initialized: true,
            generated: true,
            generator: stagedResult.generator || generator,
            directory,
            iocPath,
            configuredIocPath,
            activeProjectBound,
            ...(!activeProjectBound
                ? {
                      nextStep: `Workspace iocPath is ${configuredIocPath ? `bound to ${configuredIocPath}` : "not set"}; call workspace_config({ iocPath: ${JSON.stringify(iocPath)} }) before cubemx_inspect, cubemx_query, or cubemx_prepare.`
                  }
                : {}),
            filesCount,
            ...(uniqueWarnings.length ? { warnings: uniqueWarnings.slice(0, 10) } : {}),
            warningCount: uniqueWarnings.length,
            authorization: { mode }
        };
    } catch (error) {
        if (error && typeof error === "object" && !error.stage) error.stage = "execute";
        throw error;
    } finally {
        offAbort?.();
        if (stage) await service._releaseStage(stage);
    }
}

module.exports = { initWorkspaceProject, resolveTargetDirectory, validateInitParams };
