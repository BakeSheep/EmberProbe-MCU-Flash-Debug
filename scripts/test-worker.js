"use strict";
const path = require("path");
const Module = require("module");

const root = path.resolve(__dirname, "..");
const nodeModulesSegment = path.sep + "node_modules" + path.sep;
const renderHelperPath = path.join(root, "test", "helpers", "render-webview.js");
const origCwd = process.cwd();
const origExit = process.exit.bind(process);
const origSetTimeout = globalThis.setTimeout;
const origClearTimeout = globalThis.clearTimeout;
const origSetInterval = globalThis.setInterval;
const origClearInterval = globalThis.clearInterval;
const baselineEnv = { ...process.env };
const trackedTimeouts = new Set();
const trackedIntervals = new Set();
const MONITORED_EVENTS = [
    "exit",
    "beforeExit",
    "uncaughtException",
    "unhandledRejection",
    "SIGINT",
    "SIGTERM",
    "warning"
];

/** @type {any} */
const wrappedSetTimeout = function trackedSetTimeout(fn, delay, ...args) {
    const handle = origSetTimeout(
        (...cbArgs) => {
            trackedTimeouts.delete(handle);
            if (typeof fn === "function") return fn(...cbArgs);
        },
        delay,
        ...args
    );
    trackedTimeouts.add(handle);
    return handle;
};
for (const sym of Object.getOwnPropertySymbols(origSetTimeout)) {
    wrappedSetTimeout[sym] = /** @type {any} */ (origSetTimeout)[sym];
}
globalThis.setTimeout = wrappedSetTimeout;
globalThis.clearTimeout = function trackedClearTimeout(handle) {
    trackedTimeouts.delete(handle);
    return origClearTimeout(handle);
};
/** @type {any} */
const wrappedSetInterval = function trackedSetInterval(fn, delay, ...args) {
    const handle = origSetInterval(fn, delay, ...args);
    trackedIntervals.add(handle);
    return handle;
};
globalThis.setInterval = wrappedSetInterval;
globalThis.clearInterval = function trackedClearInterval(handle) {
    trackedIntervals.delete(handle);
    return origClearInterval(handle);
};

let running = null;

function restoreEnvironment(overrides) {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, baselineEnv);
    for (const key of Object.keys(process.env)) {
        if (
            [
                "path",
                "home",
                "userprofile",
                "openocd_scripts",
                "tmp",
                "temp",
                "tmpdir",
                "emberprobe_bridge_instance",
                "emberprobe_workspace"
            ].includes(key.toLowerCase())
        )
            delete process.env[key];
    }
    Object.assign(process.env, overrides);
}

function cleanupAfterTest(job) {
    const renderHelper = require.cache[renderHelperPath]?.exports;
    if (renderHelper && typeof renderHelper.closeAll === "function") renderHelper.closeAll();
    for (const handle of trackedTimeouts) origClearTimeout(handle);
    trackedTimeouts.clear();
    for (const handle of trackedIntervals) origClearInterval(handle);
    trackedIntervals.clear();
    for (const event of MONITORED_EVENTS) {
        const baseline = job.listeners.get(event);
        for (const listener of process.rawListeners(event)) {
            if (!baseline.has(listener))
                process.removeListener(event, /** @type {(...args: any[]) => void} */ (listener));
        }
    }
    for (const key of Object.keys(globalThis)) {
        if (!job.globalKeys.has(key)) {
            try {
                delete globalThis[key];
            } catch {
                /* Ignore non-configurable globals. */
            }
        }
    }
    try {
        process.chdir(origCwd);
    } catch {
        /* Ignore restored directory errors. */
    }
    for (const key of Object.keys(require.cache)) {
        if (!key.includes(nodeModulesSegment) && key !== __filename) delete require.cache[key];
    }
}

process.on("beforeExit", () => {
    if (!running) return;
    const job = running;
    running = null;
    if (process.channel && process.channel.ref) process.channel.ref();
    const code = Number(process.exitCode || 0);
    process.exitCode = 0;
    const durationMs = Date.now() - job.started;
    cleanupAfterTest(job);
    if (typeof process.send === "function") process.send({ type: "done", file: job.file, code, durationMs });
});

process.on("uncaughtException", (error) => {
    console.error(error);
    origExit(1);
});

process.on("unhandledRejection", (error) => {
    console.error(error);
    origExit(1);
});

process.on("message", (raw) => {
    if (!raw || typeof raw !== "object") return;
    /** @type {{ type?: string, file?: string, env?: Record<string, string> }} */
    const msg = raw;
    if (msg.type === "shutdown") {
        origExit(0);
        return;
    }
    if (msg.type !== "run" || typeof msg.file !== "string") return;
    restoreEnvironment(msg.env || {});
    process.exitCode = 0;
    const listeners = new Map(MONITORED_EVENTS.map((event) => [event, new Set(process.rawListeners(event))]));
    const globalKeys = new Set(Object.keys(globalThis));
    running = { file: msg.file, started: Date.now(), listeners, globalKeys };
    if (process.channel && process.channel.unref) process.channel.unref();
    try {
        /** @type {any} */
        const ModuleAny = Module;
        /** @type {any} */
        const mod = new Module(msg.file, null);
        mod.filename = msg.file;
        mod.paths = ModuleAny._nodeModulePaths(path.dirname(msg.file));
        require.cache[msg.file] = mod;
        require.main = mod;
        mod.load(msg.file);
    } catch (error) {
        console.error(error);
        origExit(1);
    }
});
