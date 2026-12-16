"use strict";
const fs = require("fs");
const Module = require("module");
const path = require("path");
const os = require("os");
const vm = require("vm");
const { fork, spawn, spawnSync } = require("child_process");
const { groupFor, testsForGroup } = require("./test-groups");
const root = path.resolve(__dirname, "..");
const workerEntry = path.join(__dirname, "test-worker.js");

function discover(directory, recursive = false) {
    return fs
        .readdirSync(directory, { withFileTypes: true })
        .flatMap((entry) => {
            const file = path.join(directory, entry.name);
            return entry.isDirectory() ? (recursive ? discover(file, true) : []) : [file];
        })
        .filter((file) => file.endsWith(".js"))
        .sort();
}

function terminateTree(child) {
    if (!child.pid) return;
    if (process.platform === "win32") {
        const result = spawnSync(
            path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
            ["/pid", String(child.pid), "/T", "/F"],
            {
                windowsHide: true,
                timeout: 5000
            }
        );
        if (result.status !== 0) child.kill("SIGKILL");
    } else {
        try {
            process.kill(-child.pid, "SIGKILL");
        } catch (error) {
            if (error.code !== "ESRCH") throw error;
        }
    }
}

function checkSyntaxFile(file, options = {}) {
    const started = Date.now();
    const relative = path.relative(root, file).replace(/\\/g, "/");
    console.log("START " + relative);
    let code = 0;
    let output = "";
    try {
        let source = fs.readFileSync(file, "utf8");
        if (source.startsWith("#!")) source = "//" + source;
        new vm.Script(Module.wrap(source), { filename: file });
    } catch (error) {
        code = 1;
        output = (error && error.stack ? error.stack : String(error)) + "\n";
    }
    const durationMs = Date.now() - started;
    if (options.reportDir && (options.keepLogs || code !== 0))
        fs.writeFileSync(path.join(options.reportDir, relative.replace(/[^a-zA-Z0-9.-]/g, "_") + ".log"), output);
    if (output) process.stderr.write(output);
    console.log((code ? "FAIL " : "PASS ") + relative + " (" + durationMs + "ms, exit " + code + ")");
    return { file: relative, code, signal: null, timedOut: false, durationMs, output };
}

async function runFile(file, options = {}) {
    if (options.syntax) return checkSyntaxFile(file, options);
    const started = Date.now();
    const relative = path.relative(root, file).replace(/\\/g, "/");
    console.log("START " + relative);
    const args = options.syntax ? ["--check", file] : [file];
    const log = [];
    let timedOut = false;
    const env = { ...process.env };
    // macOS exposes /var through a symlink. Give every child a canonical, private
    // temp root so new fixtures do not repeat platform-specific path assertions.
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-test-env-")));
    const temp = path.join(sandbox, "tmp");
    fs.mkdirSync(temp);
    for (const key of Object.keys(env)) {
        if (["path", "home", "userprofile", "openocd_scripts", "tmp", "temp", "tmpdir"].includes(key.toLowerCase()))
            delete env[key];
    }
    env.PATH = sandbox;
    env.HOME = sandbox;
    env.USERPROFILE = sandbox;
    env.XDG_CONFIG_HOME = sandbox;
    env.TMPDIR = temp;
    env.TMP = temp;
    env.TEMP = temp;
    delete env.OPENOCD_SCRIPTS;
    // Bridge locator tests read only their own registry and must never reach a developer's running EmberProbe window.
    env.EMBERPROBE_BRIDGE_REGISTRY = path.join(sandbox, "agent-bridges");
    delete env.EMBERPROBE_BRIDGE_INSTANCE;
    delete env.EMBERPROBE_WORKSPACE;
    // Share V8 bytecode compilation across test child processes (especially jsdom and src modules).
    if (!env.NODE_COMPILE_CACHE) {
        const compileCache = options.compileCache || path.join(root, ".cache", "node-compile-cache");
        fs.mkdirSync(compileCache, { recursive: true });
        env.NODE_COMPILE_CACHE = compileCache;
    }
    let result;
    try {
        result = await new Promise((resolve) => {
            const child = spawn(process.execPath, args, {
                cwd: root,
                env,
                windowsHide: true,
                detached: process.platform !== "win32",
                stdio: ["ignore", "pipe", "pipe"]
            });
            const capture = (stream, chunk) => {
                log.push(chunk.toString());
                if (options.stream !== false) stream.write(chunk);
            };
            child.stdout.on("data", (chunk) => capture(process.stdout, chunk));
            child.stderr.on("data", (chunk) => capture(process.stderr, chunk));
            child.on("error", (error) => log.push(error.stack || error.message));
            const timer = setTimeout(() => {
                timedOut = true;
                log.push("Test exceeded its execution timeout");
                terminateTree(child);
            }, options.timeoutMs || 120000);
            child.on("close", (code, signal) => {
                clearTimeout(timer);
                resolve({
                    file: relative,
                    code: timedOut ? 124 : (code ?? 1),
                    signal,
                    timedOut,
                    durationMs: Date.now() - started
                });
            });
        });
    } finally {
        fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    const output = log.join("");
    if (options.reportDir && (options.keepLogs || result.code !== 0))
        fs.writeFileSync(path.join(options.reportDir, relative.replace(/[^a-zA-Z0-9.-]/g, "_") + ".log"), output);
    if (options.stream === false && output) process.stdout.write(output);
    console.log(
        (result.code ? "FAIL " : "PASS ") + relative + " (" + result.durationMs + "ms, exit " + result.code + ")"
    );
    return { ...result, output };
}

function optionValue(args, name) {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
}

function parseJobs(args, env = process.env) {
    if (args.includes("--jobs") && optionValue(args, "--jobs") === undefined)
        throw new Error("--jobs requires a value");
    const raw = optionValue(args, "--jobs") ?? env.EMBERPROBE_TEST_JOBS;
    if (raw === undefined || raw === "")
        return Math.max(1, Math.min(8, typeof os.availableParallelism === "function" ? os.availableParallelism() : 4));
    const jobs = Number(raw);
    if (!Number.isInteger(jobs) || jobs < 1) throw new Error("--jobs must be a positive integer");
    return jobs;
}

function createSandboxEnv(compileCache) {
    // macOS exposes /var through a symlink. Give every test a canonical, private temp root.
    const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-test-env-")));
    const temp = path.join(sandbox, "tmp");
    fs.mkdirSync(temp);
    return {
        sandbox,
        env: {
            PATH: sandbox,
            HOME: sandbox,
            USERPROFILE: sandbox,
            XDG_CONFIG_HOME: sandbox,
            TMPDIR: temp,
            TMP: temp,
            TEMP: temp,
            EMBERPROBE_BRIDGE_REGISTRY: path.join(sandbox, "agent-bridges"),
            NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || compileCache
        }
    };
}

function finalizeFileResult(relative, result, output, options) {
    if (options.reportDir && (options.keepLogs || result.code !== 0))
        fs.writeFileSync(path.join(options.reportDir, relative.replace(/[^a-zA-Z0-9.-]/g, "_") + ".log"), output);
    if (options.stream === false && output) process.stdout.write(output);
    console.log(
        (result.code ? "FAIL " : "PASS ") + relative + " (" + result.durationMs + "ms, exit " + result.code + ")"
    );
    return { ...result, output };
}

async function runFilesPooled(files, options = {}) {
    if (options.syntax) return files.map((file) => checkSyntaxFile(file, options));
    const jobs = Math.max(1, Math.min(options.jobs || 1, files.length || 1));
    const compileCache = options.compileCache || path.join(root, ".cache", "node-compile-cache");
    fs.mkdirSync(compileCache, { recursive: true });
    const timeoutMs = options.timeoutMs || 120000;
    const stream = jobs === 1 && options.stream !== false;
    const results = new Array(files.length);
    let next = 0;

    function runWorkerSlot() {
        return new Promise(
            /** @param {(value?: void) => void} resolve */
            (resolve) => {
                let child = null;
                let current = null;
                let shuttingDown = false;

                function spawnWorker() {
                    const env = { ...process.env, NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || compileCache };
                    child = fork(workerEntry, [], {
                        cwd: root,
                        env,
                        windowsHide: true,
                        detached: process.platform !== "win32",
                        stdio: ["ignore", "pipe", "pipe", "ipc"]
                    });
                    const capture = (dest, chunk) => {
                        if (!current) return;
                        current.log.push(chunk.toString());
                        if (stream) dest.write(chunk);
                    };
                    child.stdout.on("data", (chunk) => capture(process.stdout, chunk));
                    child.stderr.on("data", (chunk) => capture(process.stderr, chunk));
                    child.on("error", (error) => {
                        if (current) current.log.push(error.stack || error.message);
                    });
                    child.on("message", (msg) => {
                        if (!msg || msg.type !== "done" || !current) return;
                        const job = current;
                        current = null;
                        clearTimeout(job.timer);
                        fs.rmSync(job.sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
                        const output = job.log.join("");
                        results[job.index] = finalizeFileResult(
                            job.relative,
                            {
                                file: job.relative,
                                code: msg.code,
                                signal: null,
                                timedOut: false,
                                durationMs: msg.durationMs
                            },
                            output,
                            { ...options, stream }
                        );
                        if (msg.code !== 0) {
                            // Respawn after a failing test so partial state cannot leak to the next file.
                            const dying = child;
                            child = null;
                            shuttingDown = true;
                            dying.once("exit", () => {
                                shuttingDown = false;
                                dispatch();
                            });
                            if (dying.connected) dying.send({ type: "shutdown" });
                            else terminateTree(dying);
                            return;
                        }
                        dispatch();
                    });
                    child.on("exit", (code, signal) => {
                        if (shuttingDown) return;
                        if (!current) {
                            child = null;
                            return;
                        }
                        const job = current;
                        current = null;
                        child = null;
                        clearTimeout(job.timer);
                        fs.rmSync(job.sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
                        const output = job.log.join("");
                        results[job.index] = finalizeFileResult(
                            job.relative,
                            {
                                file: job.relative,
                                code: job.timedOut ? 124 : (code ?? 1),
                                signal,
                                timedOut: job.timedOut,
                                durationMs: Date.now() - job.started
                            },
                            output,
                            { ...options, stream }
                        );
                        dispatch();
                    });
                }

                function finishSlot() {
                    if (!child) return resolve();
                    const active = child;
                    child = null;
                    shuttingDown = true;
                    active.once("exit", () => resolve());
                    if (active.connected) active.send({ type: "shutdown" });
                    else terminateTree(active);
                }

                function dispatch() {
                    const index = next++;
                    if (index >= files.length) return finishSlot();
                    if (!child) spawnWorker();
                    const file = files[index];
                    const relative = path.relative(root, file).replace(/\\/g, "/");
                    console.log("START " + relative);
                    const { sandbox, env } = createSandboxEnv(compileCache);
                    const job = {
                        index,
                        file,
                        relative,
                        sandbox,
                        started: Date.now(),
                        log: [],
                        timedOut: false,
                        timer: null
                    };
                    job.timer = setTimeout(() => {
                        job.timedOut = true;
                        job.log.push("Test exceeded its execution timeout");
                        if (child) terminateTree(child);
                    }, timeoutMs);
                    current = job;
                    child.send({ type: "run", file, env });
                }

                dispatch();
            }
        );
    }

    await Promise.all(Array.from({ length: jobs }, () => runWorkerSlot()));
    return results;
}

async function runFiles(files, options = {}) {
    if (options.syntax) return files.map((file) => checkSyntaxFile(file, options));
    if (options.pool) return runFilesPooled(files, options);
    const jobs = Math.max(1, Math.min(options.jobs || 1, files.length || 1));
    if (jobs === 1) {
        const results = [];
        for (const file of files) results.push(await runFile(file, options));
        return results;
    }
    const results = new Array(files.length);
    let next = 0;
    async function worker() {
        while (true) {
            const index = next++;
            if (index >= files.length) return;
            results[index] = await runFile(files[index], { ...options, stream: false });
        }
    }
    await Promise.all(Array.from({ length: jobs }, () => worker()));
    return results;
}

function readPreviousDurations(reportDir) {
    try {
        const previous = JSON.parse(fs.readFileSync(path.join(reportDir, "summary.json"), "utf8"));
        return new Map(
            (previous.results || [])
                .filter((entry) => typeof entry.file === "string" && Number.isFinite(entry.durationMs))
                .map((entry) => [entry.file, entry.durationMs])
        );
    } catch {
        return new Map();
    }
}

function scheduleFiles(files, priorDurations) {
    return [...files].sort((a, b) => {
        const relA = path.relative(root, a).replace(/\\/g, "/");
        const relB = path.relative(root, b).replace(/\\/g, "/");
        const durA = priorDurations.get(relA);
        const durB = priorDurations.get(relB);
        if (durA !== undefined && durB !== undefined && durA !== durB) return durB - durA;
        if (durA !== undefined && durB === undefined) return -1;
        if (durA === undefined && durB !== undefined) return 1;
        const fastA = groupFor(a) === "fast" ? 1 : 0;
        const fastB = groupFor(b) === "fast" ? 1 : 0;
        if (fastA !== fastB) return fastA - fastB;
        return relA.localeCompare(relB);
    });
}

async function main(args = process.argv.slice(2)) {
    const syntaxOnly = args.includes("--syntax");
    const releaseOnly = args.includes("--release");
    const requestedGroup = optionValue(args, "--group");
    if (args.includes("--group") && requestedGroup === undefined) throw new Error("--group requires a value");
    const group = requestedGroup || (releaseOnly ? "release" : "core");
    // Validate names before deriving or clearing any report path.
    const testFiles = testsForGroup(root, group);
    if (releaseOnly && group !== "release") throw new Error("--release cannot select a different test group");
    const testsOnly = args.includes("--tests") || args.includes("--quality") || releaseOnly || requestedGroup;
    const reportName = syntaxOnly ? "syntax" : releaseOnly ? "release" : group === "core" ? "tests" : "tests-" + group;
    const reportDir = path.join(root, "test-results", reportName);
    const jobs = parseJobs(args);
    const keepLogs = args.includes("--keep-logs");
    const priorDurations = readPreviousDurations(reportDir);
    const compileCache = process.env.NODE_COMPILE_CACHE || path.join(root, ".cache", "node-compile-cache");
    fs.mkdirSync(compileCache, { recursive: true });
    fs.rmSync(reportDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.mkdirSync(reportDir, { recursive: true });
    const metadata = {
        platform: process.platform,
        arch: process.arch,
        os: os.release(),
        node: process.version,
        npm: process.env.npm_config_user_agent || "direct node invocation",
        group,
        jobs,
        sha:
            process.env.GITHUB_SHA ||
            spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout?.trim()
    };
    console.log(JSON.stringify(metadata));
    const results = [];
    if (!testsOnly) {
        results.push(
            ...(await runFiles(
                ["src", "scripts"]
                    .flatMap((dir) => discover(path.join(root, dir), true))
                    .concat(
                        discover(path.join(root, "website")),
                        discover(path.join(root, "mockup"), true).filter(
                            (file) => !file.startsWith(path.join(root, "mockup", "dist") + path.sep)
                        )
                    ),
                { syntax: true, reportDir, jobs, keepLogs }
            ))
        );
    }
    if (!syntaxOnly) {
        // Schedule slowest tests first (prior durations, falling back to integration before fast) to minimize worker tail lag.
        const scheduled = jobs > 1 ? scheduleFiles(testFiles, priorDurations) : testFiles;
        const runResults = await runFiles(scheduled, { reportDir, jobs, keepLogs, compileCache, pool: true });
        if (scheduled !== testFiles) {
            const byFile = new Map(runResults.map((entry) => [entry.file, entry]));
            results.push(...testFiles.map((file) => byFile.get(path.relative(root, file).replace(/\\/g, "/"))));
        } else {
            results.push(...runResults);
        }
    }
    const failed = results.filter((result) => result.code !== 0);
    const reportResults = results.map(({ output, ...result }) => result);
    fs.writeFileSync(
        path.join(reportDir, "summary.json"),
        JSON.stringify({ metadata, results: reportResults, failed: failed.length }, null, 2)
    );
    console.log(results.length + " files checked; " + failed.length + " failed");
    process.exitCode = failed.length ? 1 : 0;
}

if (require.main === module)
    main().catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
module.exports = {
    discover,
    main,
    optionValue,
    parseJobs,
    readPreviousDurations,
    runFile,
    runFiles,
    runFilesPooled,
    scheduleFiles
};
