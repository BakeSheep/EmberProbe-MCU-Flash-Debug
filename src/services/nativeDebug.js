"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { Transform } = require("stream");
const { pipeline } = require("stream/promises");
const { SamplingSession } = require("../samplingSession");
const { HOOKS } = require("./debugImages");
const { MAX_ELF_BYTES, inspectElf } = require("../../skills/_emberprobe/elf-file");

function unsupported(key, detail) {
    return Object.assign(new Error(detail), { code: "BACKEND_UNSUPPORTED", i18nKey: key, retryable: false });
}

function validateNativeDebug(configuration, server, rtos, request) {
    if (server.serverGroup || server.numberOfProcessors > 1 || server.targetProcessor || server.targetName)
        throw unsupported("backend.debugSingleCore", "probe-rs requires a single Cortex-M target");
    if (server.serverpath)
        throw unsupported("backend.debugOpenOcdOption", "serverpath configures an OpenOCD executable");
    if (rtos && rtos !== "none") throw unsupported("backend.rtos", "probe-rs does not support RTOS-aware GDB threads");
    for (const key of HOOKS) {
        if (configuration[key]?.some((command) => /^\s*(?:monitor|mon)\b/i.test(command)))
            throw unsupported("backend.debugOpenOcdOption", `${key} contains a monitor command`);
    }
    if (request === "launch" && configuration.loadFiles?.length !== 0 && configuration.preLaunchCommands?.length)
        throw unsupported("backend.debugPreLaunch", "Native firmware programming completes before GDB starts");
}

async function snapshot(file, destination, maxBytes) {
    const before = await fs.promises.stat(file);
    if (!before.isFile() || before.size > maxBytes)
        throw new Error("Native debug images exceed the 64 MiB batch limit");
    const hash = crypto.createHash("sha256");
    let copied = 0;
    await pipeline(
        fs.createReadStream(file, { end: maxBytes }),
        new Transform({
            transform(bytes, _encoding, callback) {
                copied += bytes.length;
                if (copied > maxBytes) return callback(new Error("Native debug images exceed the 64 MiB batch limit"));
                hash.update(bytes);
                callback(null, bytes);
            }
        }),
        fs.createWriteStream(destination, { flags: "wx", mode: 0o600 })
    );
    const after = await fs.promises.stat(file);
    if (copied !== before.size || copied !== after.size || after.mtimeMs !== before.mtimeMs)
        throw new Error("A firmware image changed during native debug preparation");
    return { sha256: hash.digest("hex"), size: copied };
}

async function withDebugImages({ cwd, elf, elfSha256, request, loadFiles }, start) {
    const images = request === "attach" ? [] : (loadFiles ?? [{ file: elf, format: "elf" }]);
    if (!images.length) return start([]);
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "emberprobe-probe-rs-launch-"));
    try {
        let budget = MAX_ELF_BYTES;
        const inputs = [];
        for (const [index, image] of images.entries()) {
            const file = path.join(directory, `image-${index}`);
            const { sha256, size } = await snapshot(path.resolve(cwd, image.file), file, budget);
            budget -= size;
            if (loadFiles === undefined && sha256 !== elfSha256)
                throw new Error("The ELF changed during native debug preparation");
            inputs.push({
                file,
                format: image.format,
                sha256,
                ...(image.address === undefined ? {} : { address: Number(image.address) }),
                ...(image.offset === undefined
                    ? {}
                    : { offset: image.offset.startsWith("-") ? -Number(image.offset.slice(1)) : Number(image.offset) })
            });
        }
        return await start(inputs);
    } finally {
        await fs.promises.rm(directory, { recursive: true, force: true });
    }
}

class NativeDebugSession extends SamplingSession {
    constructor(options, handlers) {
        super({ ...options, mode: "debug" }, handlers);
        this.state = "new";
    }

    get ready() {
        return this.state === "ready" && !this.stopped;
    }

    async start() {
        this.state = "starting";
        const result = await super.start();
        if (this.state !== "starting") throw new Error("Native debug startup was cancelled");
        this.state = "ready";
        return result;
    }

    async stop() {
        this.state = "stopping";
        try {
            if (!(await super.stop()))
                throw Object.assign(new Error("The probe-rs process exit could not be confirmed"), {
                    code: "DEBUG_SERVER_STOP_FAILED"
                });
            this.state = "stopped";
            return true;
        } catch (error) {
            this.state = "stop-failed";
            throw error;
        }
    }
}

async function assertDebugElf(file, expected) {
    if ((await inspectElf(file)).sha256 !== expected)
        throw new Error("The ELF changed during native debug startup. Restart with the current ELF");
}

module.exports = { NativeDebugSession, validateNativeDebug, withDebugImages, assertDebugElf };
