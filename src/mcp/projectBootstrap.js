"use strict";
// Standalone stdio only. The client can request a project, never an executable, command or permission grant.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { ConfirmationStore, fingerprint } = require("../confirmationStore");
const { CubeMxService } = require("../services/cubemxService");
const { parseIoc, hash } = require("../services/cubemxProject");
const { validateStructuralIoc } = require("../services/cubemxCandidate");
const { parseIoc2, summarize } = require("../services/cubemx2Project");
const { installation, applicationBundle } = require("../services/cubemx2Environment");
const { startBackend, closeBackend } = require("../services/cubemx2Backend");
const { projectFolder } = require("../fileIdentity");
const { runCmakePreset, validCmakePreset } = require("../services/preFlashBuild");
const confirm = require("./confirm");
const io = fs.promises;
function fail(message, code = "PROJECT_INIT_INVALID") {
    throw Object.assign(new Error(message), { code, retryable: false });
}
function directory(value) {
    if (
        !path.isAbsolute(value) ||
        /[\x00-\x1f"\u202a-\u202e\u2066-\u2069]/.test(value) ||
        value.split(/[\\/]/).includes("..")
    )
        fail("Choose an absolute project directory under an existing parent");
    const root = path.resolve(value);
    const parent = path.dirname(root);
    if (root === parent || fs.realpathSync(parent) !== parent) fail("Choose a canonical parent without symlinks");
    const stat = fs.lstatSync(root, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || fs.readdirSync(root).length))
        fail("Choose a new or empty directory. No existing files will be replaced.", "PROJECT_NOT_EMPTY");
    const p = fs.statSync(parent);
    return { root, parentId: [p.dev, p.ino], directoryId: stat ? [stat.dev, stat.ino] : null };
}

function configuredTool(value, setting) {
    if (!value || !path.isAbsolute(value))
        fail(
            "Set " + setting + " to a trusted absolute executable in the MCP server environment",
            "PROJECT_TOOL_REQUIRED"
        );
    const file = fs.realpathSync(value);
    const stat = fs.statSync(file);
    if (!stat.isFile()) fail("Expected an executable file");
    return { file, size: stat.size, mtime: stat.mtimeMs, ino: stat.ino };
}

// Run the single creation command on a private backend. Only the validated IOC is fed to the normal generator.
async function createIoc2(tool, cpn, name, temp, signal, deps) {
    const mx = deps.cubemx2 || {};
    const launcher = await (mx.installation || installation)(tool);
    const bundle = await (mx.applicationBundle || applicationBundle)(launcher, launcher.version || undefined);
    const location = path.join(temp, "create");
    await io.mkdir(location);
    const backend = await (mx.startBackend || startBackend)(bundle, {
        userDataDir: path.join(temp, "backend-user-data"),
        onExitUnconfirmed: deps.onExitUnconfirmed,
        signal
    });
    try {
        await backend.run(
            ["project", "create-from-mcu", "--cpn=" + cpn, "--project-location=" + location, "--project-name=" + name],
            { cwd: location, signal, timeoutMs: 120000 }
        );
    } finally {
        if (!(await closeBackend(backend, deps.onExitUnconfirmed)))
            fail("CubeMX2 backend exit unconfirmed", "CUBEMX2_EXIT_UNCONFIRMED");
    }
    for (const dir of [location, path.join(location, name)]) {
        const file = path.join(dir, name + ".ioc2");
        const stat = await io.lstat(file).catch(() => null);
        if (!stat?.isFile() || stat.size > 8388608 || (await io.realpath(file)) !== file) continue;
        const text = await io.readFile(file, "utf8");
        const summary = summarize(parseIoc2(text), file);
        if (summary.chip !== cpn || summary.projectName !== name || summary.cubemx2Version !== bundle.version)
            fail("Created project differs from requested MCU, name or CubeMX2 version");
        return text;
    }
    fail("CubeMX2 did not create the expected .ioc2", "CUBEMX2_PROJECT_INVALID");
}

// Do not depend on recursive readdir or Dirent.parentPath in older Electron runtimes.
async function outputEntries(parent, files = []) {
    for (const entry of await io.readdir(parent, { withFileTypes: true })) {
        if (!entry.isFile() && !entry.isDirectory()) fail("Generated links are unsupported");
        const src = path.join(parent, entry.name);
        files.push({ src, directory: entry.isDirectory() });
        if (entry.isDirectory()) await outputEntries(src, files);
    }
    return files;
}

// Validate the saved IOC rather than relying on a CLI success banner.
async function createIoc(plan, temp, signal, deps) {
    const { name, mcu, tool } = plan;
    const launcher = await (deps.installation || require("../services/cubemxEnvironment").installation)(tool.file, {
        platform: deps.platform
    });
    const location = path.join(temp, "create");
    await io.mkdir(location);
    const file = path.join(location, name + ".ioc");
    await require("../services/cubemxRunner").runCubeMx(launcher, location, name + ".ioc", {
        createMcu: mcu,
        onExitUnconfirmed: deps.onExitUnconfirmed,
        signal,
        spawn: deps.spawn,
        timeoutMs: 120000
    });
    const stat = await io.lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.size > 1048576 || (await io.realpath(file)) !== file)
        fail("CubeMX did not save the requested .ioc", "CUBEMX_IOC_INVALID");
    const content = await io.readFile(file, "utf8");
    const values = parseIoc(content);
    validateStructuralIoc(values);
    if (
        values["Mcu.Name"] !== mcu ||
        values["ProjectManager.ProjectName"] !== name ||
        values["ProjectManager.TargetToolchain"] !== "CMake" ||
        values["MxCube.Version"] !== launcher.version
    )
        fail("Saved MCU, project name, CMake toolchain or CubeMX version does not match", "CUBEMX_IOC_INVALID");
    return content;
}

async function generate(plan, content, signal, deps, busy) {
    const { root, cpn, name, generator, tool } = plan;
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    if (busy.has(key)) fail("Project generation still busy", "CUBEMX_BUSY");
    busy.add(key);
    let temp, exit;
    const cleanup = async () => {
        try {
            if (temp) await io.rm(temp, { recursive: true, force: true });
        } finally {
            busy.delete(key);
        }
    };
    deps = {
        ...deps,
        onExitUnconfirmed: (promise) => {
            exit = promise;
        }
    };
    try {
        temp = await io.mkdtemp(path.join(os.tmpdir(), "ember-init-"));
        if (plan.mcu) content = await createIoc(plan, temp, signal, deps);
        if (cpn) content = await createIoc2(tool.file, cpn, name, temp, signal, deps);
        signal?.throwIfAborted();
        // Generate in isolation. Publish only after successful validation and a second empty-directory check.
        const stage = path.join(temp, "source", name);
        await io.mkdir(stage, { recursive: true });
        const file = name + (generator === "cubemx2" ? ".ioc2" : ".ioc");
        const iocPath = path.join(stage, file);
        await io.writeFile(iocPath, content, { flag: "wx" });
        const service = new CubeMxService({
            ...deps,
            roots: () => [stage],
            config: () => ({ iocPath, cubemxPath: tool.file, cubemx2Path: tool.file }),
            storage: { get: () => undefined },
            storageDir: path.join(temp, "storage"),
            stagingDir: path.join(temp, "staging")
        });
        const preview = await service.prepare({ summary: true });
        if (!preview.confirmationId) fail("Missing generation plan");
        const result = await service.execute(
            {
                confirmationId: preview.confirmationId,
                ...(preview.candidateHash ? { candidateHash: preview.candidateHash } : {})
            },
            signal
        );
        if (exit) fail("CubeMX2 backend exit unconfirmed", "CUBEMX2_EXIT_UNCONFIRMED");
        if (!result.generated) fail("Generation failed", "CUBEMX_GENERATION_FAILED");
        signal?.throwIfAborted();
        const files = await outputEntries(stage);
        const fresh = directory(root);
        if (fingerprint(fresh) !== fingerprint({ root, parentId: plan.parentId, directoryId: plan.directoryId }))
            fail("Destination changed during generation", "CONTEXT_STALE");
        if (!fresh.directoryId) await io.mkdir(root, { mode: 0o700 });
        const folder = projectFolder(root, fresh.directoryId);
        // Never merge directories or overwrite files, including those created while generating.
        for (const { src, directory: isDirectory } of files) {
            const dest = path.join(root, path.relative(stage, src));
            if ((await io.realpath(path.dirname(dest))) !== path.dirname(dest)) fail("Linked output directory");
            if (isDirectory) await io.mkdir(dest);
            else await io.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
        }
        return { folder, directory: root, iocPath: file, generated: true, warningCount: result.warningCount };
    } catch (error) {
        if (exit) {
            error.details = { ...error.details, stagePath: temp };
            if (cpn) error.code = "CUBEMX2_EXIT_UNCONFIRMED";
        }
        throw error;
    } finally {
        if (exit) void exit.then(cleanup).catch(() => {});
        else await cleanup();
    }
}

// Only an explicitly configured host executable receives the published folder as its sole argument.
function launchEditor(file, root) {
    const { ELECTRON_RUN_AS_NODE: _node, ...env } = process.env;
    return new Promise((resolve, reject) => {
        const child = spawn(file, [root], { shell: false, detached: true, stdio: "ignore", env });
        child.once("error", reject);
        child.once("spawn", () => {
            child.unref();
            resolve(true);
        });
    });
}

function projectInitializer(deps = {}) {
    const confirmations = new ConfirmationStore();
    const busy = new Set();
    return async (args, env, approve, extra) => {
        const { cpn, mcu, name, content, buildPreset, openEditor } = args;
        if (
            !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) ||
            [cpn, mcu, content].filter(Boolean).length !== 1 ||
            (mcu && !/^STM32[A-Za-z0-9()_-]{4,40}$/.test(mcu)) ||
            (cpn && !/^STM32[A-Z0-9]{4,32}$/.test(cpn))
        )
            fail("Specify a safe project name and exactly one MCU or .ioc");
        if (buildPreset !== undefined && !validCmakePreset(buildPreset)) fail("Invalid preset");
        const target = directory(args.directory);
        const { root } = target;
        const parent = env.EMBERPROBE_PROJECTS_ROOT;
        if (
            (parent && (!path.isAbsolute(parent) || fs.realpathSync(parent) !== path.dirname(root))) ||
            env.EMBERPROBE_BRIDGE_INSTANCE ||
            (env.EMBERPROBE_WORKSPACE && path.resolve(env.EMBERPROBE_WORKSPACE) !== root)
        )
            fail("Use standalone MCP and a direct child of the authorized projects root", "PATH_OUTSIDE_WORKSPACE");
        const generator = cpn ? "cubemx2" : "cubemx";
        let chip = cpn || mcu;
        if (content) {
            const values = parseIoc(content);
            validateStructuralIoc(values);
            if (values["ProjectManager.ProjectName"] !== name || values["ProjectManager.TargetToolchain"] !== "CMake")
                fail("Choose a CMake .ioc matching the project name");
            chip = values["Mcu.Name"];
        }
        const key = cpn ? "EMBERPROBE_CUBEMX2_PATH" : "EMBERPROBE_CUBEMX_PATH";
        const identity = () => ({
            ...directory(root),
            name,
            generator,
            cpn,
            mcu,
            chip,
            sha256: content ? hash(content) : undefined,
            tool: configuredTool(env[key], key),
            buildPreset,
            editor: openEditor ? configuredTool(env.EMBERPROBE_EDITOR_PATH, "EMBERPROBE_EDITOR_PATH") : undefined,
            cmake: buildPreset ? configuredTool(env.EMBERPROBE_CMAKE_PATH, "EMBERPROBE_CMAKE_PATH") : undefined
        });
        const plan = identity();
        const question =
            "Create and generate " +
            JSON.stringify(name) +
            " for " +
            JSON.stringify(chip) +
            " in " +
            JSON.stringify(root) +
            " using " +
            JSON.stringify(plan.tool.file) +
            "?" +
            (buildPreset
                ? " This also executes generated project scripts with " +
                  JSON.stringify(plan.cmake.file) +
                  " (configure and build preset " +
                  buildPreset +
                  ")."
                : "") +
            (openEditor
                ? " Open that folder with " + JSON.stringify(plan.editor.file) + " without granting workspace trust."
                : "");
        const request = {
            question,
            choices: ["once"],
            confirmationRequired: true,
            project: root,
            target: chip,
            tool: plan.tool.file,
            ...(content ? { ioc: { path: name + ".ioc", sha256: plan.sha256 } } : {})
        };
        const id = args.confirmationId;
        if (id) {
            if (!parent || buildPreset || openEditor || !confirmations.consume(id, plan)) throw confirm.denied();
        } else if (!(await approve(request, extra))) {
            if (!parent || buildPreset || openEditor)
                fail(
                    "Use a client supporting elicitation, or configure EMBERPROBE_PROJECTS_ROOT and omit buildPreset and openEditor",
                    "PROJECT_APPROVAL_REQUIRED"
                );
            return confirm.pending({ ...request, ...confirmations.request(plan) });
        }
        extra.signal?.throwIfAborted();
        if (fingerprint(identity()) !== fingerprint(plan)) fail("Project or tools changed", "CONTEXT_STALE");
        const { folder, ...generated } = await generate(plan, content, extra.signal, deps, busy);
        let build;
        if (buildPreset) {
            const assertCurrent = () => {
                extra.signal?.throwIfAborted();
                projectFolder(root, folder);
                if (
                    fingerprint(configuredTool(env.EMBERPROBE_CMAKE_PATH, "EMBERPROBE_CMAKE_PATH")) !==
                    fingerprint(plan.cmake)
                )
                    fail("Build target or tool changed", "CONTEXT_STALE");
            };
            try {
                assertCurrent();
                build = await runCmakePreset(
                    {
                        buildDir: root,
                        spawnFn: deps.cmakeSpawn || spawn,
                        executable: plan.cmake.file,
                        cancelSignal: extra.signal
                    },
                    buildPreset,
                    assertCurrent
                );
            } catch (error) {
                build = { error: error.code || "BUILD_FAILED", message: error.message };
            }
        }
        let editor;
        if (openEditor && !build?.error) {
            try {
                extra.signal?.throwIfAborted();
                projectFolder(root, folder);
                if (
                    fingerprint(configuredTool(env.EMBERPROBE_EDITOR_PATH, "EMBERPROBE_EDITOR_PATH")) !==
                    fingerprint(plan.editor)
                )
                    fail("Editor or project changed", "CONTEXT_STALE");
                await (deps.launchEditor || launchEditor)(plan.editor.file, root);
                editor = { launched: true };
            } catch (error) {
                editor = { launched: false, error: error.code || "EDITOR_FAILED", message: error.message };
            }
        }
        projectFolder(root, folder);
        return {
            ...generated,
            editor,
            build,
            compiled: build?.code === 0,
            nextStep: build?.error
                ? "Project generated but build failed. Inspect the CMake preset and toolchain. Open the trusted folder, bind workspaceId and retry only project_build. Do not repeat initialization."
                : (editor?.launched
                      ? "Wait for the trusted IDE window"
                      : "Open this directory in a trusted EmberProbe IDE") +
                  " and use context_get with workspaceId. Select iocPath and the verified ELF explicitly. Do not repeat initialization."
        };
    };
}
module.exports = { projectInitializer };
