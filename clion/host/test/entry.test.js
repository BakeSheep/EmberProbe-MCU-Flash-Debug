"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const { scenario } = require("../../../test/helpers/scenario");

async function checkShutdown(early) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-sidecar-exit-"));
    const workspace = path.join(root, "workspace");
    const storage = path.join(root, "storage");
    const events = path.join(root, "events");
    let child;
    try {
        fs.mkdirSync(workspace);
        fs.mkdirSync(path.join(root, "dist"));
        const adapter = { type: "emberprobe", program: path.join(__dirname, "fixtures", "mock-dap.js") };
        fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ contributes: { debuggers: [adapter] } }));
        fs.writeFileSync(
            path.join(root, "dist", "extension.js"),
            `
            const { debug } = require("vscode");
            const mark = (event) => require("node:fs").appendFileSync(${JSON.stringify(events)}, event + " ");
            exports.activate = async (context) => {
                context.subscriptions.push({ dispose: () => mark("disposed") });
                if (${early}) {
                    if (!process.stdin.readableEnded) await require("node:events").once(process.stdin, "end");
                } else {
                    debug.onDidTerminateDebugSession(() => mark("terminated"));
                    await debug.startDebugging(null, { type: "emberprobe" });
                }
            };
            exports.deactivate = async () => {
                mark("start");
                await require("node:timers/promises").setImmediate();
                mark("finish");
            };
            `
        );
        const args = [
            path.resolve(__dirname, "../entry.js"),
            "--extension-root",
            root,
            "--workspace",
            workspace,
            "--storage",
            storage,
            "--global-storage",
            storage,
            "--trusted",
            "true"
        ];
        child = spawn(process.execPath, args, {
            cwd: workspace,
            stdio: ["pipe", "pipe", "inherit"],
            timeout: 10000,
            killSignal: "SIGKILL"
        });
        const closed = once(child, "close");
        let ready = false;
        if (early) child.stdin.end();
        for await (const line of createInterface({ input: child.stdout })) {
            const message = JSON.parse(line);
            if (message.method !== "host.ready") continue;
            ready = true;
            const stop = (id) => JSON.stringify({ jsonrpc: "2.0", id, method: "host.shutdown" }) + "\n";
            child.stdin.end(stop(1) + stop(2));
        }
        assert.deepEqual(await closed, [0, null]);
        assert.equal(ready, !early);
        assert.equal(
            fs.readFileSync(events, "utf8").trim(),
            early ? "start finish disposed" : "start finish disposed terminated"
        );
    } finally {
        if (child && child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
        fs.rmSync(root, { recursive: true, force: true });
    }
}

async function run() {
    await scenario("Duplicate shutdown and EOF wait for deactivation and DAP exit", () => checkShutdown(false));
    await scenario("EOF during activation cannot leave a listening Sidecar behind", () => checkShutdown(true));
}

module.exports = { run };
