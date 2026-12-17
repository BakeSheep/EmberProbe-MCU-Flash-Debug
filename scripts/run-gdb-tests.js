"use strict";
const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const { parseJobs } = require("./run-tests");

const root = path.resolve(__dirname, "..");

function resolveArmGdb(env = process.env) {
    if (env.IMAGE_GDB) return env.IMAGE_GDB;
    for (const candidate of ["arm-none-eabi-gdb", "gdb-multiarch"]) {
        const probe = spawnSync(candidate, ["--version"], { stdio: "ignore", windowsHide: true });
        if (!probe.error && probe.status === 0) return candidate;
    }
    return "arm-none-eabi-gdb";
}

function buildCppMatrixSuites() {
    return [
        {
            name: "gdb/cpp-paused (C++17 DWARF4)",
            file: "test/gdb/cpp-paused.test.js",
            env: { CPP_STANDARD: "17", CPP_DWARF: "4" }
        },
        {
            name: "gdb/cpp-paused (C++17 DWARF5)",
            file: "test/gdb/cpp-paused.test.js",
            env: { CPP_STANDARD: "17", CPP_DWARF: "5" }
        },
        {
            name: "gdb/cpp-paused (C++20 DWARF4)",
            file: "test/gdb/cpp-paused.test.js",
            env: { CPP_STANDARD: "20", CPP_DWARF: "4" }
        },
        {
            name: "gdb/cpp-paused (C++20 DWARF5)",
            file: "test/gdb/cpp-paused.test.js",
            env: { CPP_STANDARD: "20", CPP_DWARF: "5" }
        }
    ];
}

function buildGdbSuites(env = process.env) {
    const armGdb = resolveArmGdb(env);
    const armEnv = { IMAGE_GDB: armGdb, DEBUGINFOD_URLS: "" };
    return [
        ...buildCppMatrixSuites(),
        { name: "gdb/runtime-objects (ARM)", file: "test/gdb/runtime-objects.test.js", env: armEnv },
        { name: "gdb/printer-modes", file: "test/gdb/printer-modes.test.js", env: {} },
        { name: "gdb/debug-images (ARM)", file: "test/gdb/debug-images.test.js", env: armEnv },
        { name: "gdb/external-debug (ARM)", file: "test/gdb/external-debug.test.js", env: armEnv },
        { name: "gdb/data-breakpoints (ARM)", file: "test/gdb/data-breakpoints.test.js", env: armEnv },
        { name: "gdb/dwarf-formats (ARM)", file: "test/gdb/dwarf-formats.test.js", env: armEnv },
        { name: "gdb/enum-variables (ARM)", file: "test/gdb/enum-variables.test.js", env: armEnv },
        { name: "gdb/cu-static-variables (ARM)", file: "test/gdb/cu-static-variables.test.js", env: armEnv },
        { name: "gdb/cpp-static-objects (ARM)", file: "test/gdb/cpp-static-objects.test.js", env: armEnv }
    ];
}

function runOneSuite(suite, options = {}) {
    const started = Date.now();
    const compileCache = options.compileCache || path.join(root, ".cache", "node-compile-cache");
    const env = {
        ...process.env,
        NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || compileCache,
        ...suite.env
    };
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.resolve(root, suite.file)], {
            cwd: root,
            env,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
        });
        const chunks = [];
        child.stdout.on("data", (chunk) => chunks.push(chunk));
        child.stderr.on("data", (chunk) => chunks.push(chunk));
        child.on("error", (error) => chunks.push(Buffer.from(error.stack || error.message)));
        child.on("close", (code, signal) => {
            const output = Buffer.concat(chunks).toString("utf8");
            const durationMs = Date.now() - started;
            const exitCode = code ?? 1;
            if (options.stream !== false && output) process.stdout.write(output);
            console.log(`${exitCode ? "FAIL" : "PASS"} ${suite.name} (${durationMs}ms, exit ${exitCode})`);
            resolve({ name: suite.name, file: suite.file, code: exitCode, signal, durationMs, output });
        });
    });
}

async function runGdbSuites(suites, options = {}) {
    const jobs = Math.max(1, Math.min(options.jobs || 1, suites.length || 1));
    const compileCache = options.compileCache || path.join(root, ".cache", "node-compile-cache");
    fs.mkdirSync(compileCache, { recursive: true });
    const runner = options.runSuite || runOneSuite;
    const results = new Array(suites.length);
    let next = 0;
    async function worker() {
        while (true) {
            const index = next++;
            if (index >= suites.length) return;
            results[index] = await runner(suites[index], { ...options, compileCache, stream: jobs === 1 });
        }
    }
    await Promise.all(Array.from({ length: jobs }, () => worker()));
    return results;
}

async function main(args = process.argv.slice(2)) {
    const jobs = parseJobs(args);
    const suites = args.includes("--cpp-matrix") ? buildCppMatrixSuites() : buildGdbSuites();
    const results = await runGdbSuites(suites, { jobs });
    const failed = results.filter((result) => result.code !== 0);
    for (const entry of failed) {
        if (entry.output) process.stderr.write(`\n--- ${entry.name} ---\n${entry.output}`);
    }
    console.log(`${results.length} GDB suites checked; ${failed.length} failed`);
    process.exitCode = failed.length ? 1 : 0;
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}

module.exports = { buildCppMatrixSuites, buildGdbSuites, main, resolveArmGdb, runGdbSuites, runOneSuite };
