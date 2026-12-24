"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const { once } = require("node:events");

async function run(root) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ep-runtime-"));
    const workspace = path.join(tmp, "project");
    fs.mkdirSync(workspace);
    const entry = path.join(root, "clion/host/entry.js");
    const globalDir = path.join(tmp, "global");
    const storage = path.join(globalDir, "projects", "test");
    const args = [entry, "--workspace", workspace, "--storage", storage, "--global-storage", globalDir];
    const options = { cwd: workspace, timeout: 20000, env: { ...process.env, HOME: tmp, USERPROFILE: tmp } };
    let proc;
    try {
        for (const extra of [[], ["--trusted", "false"], ["--trusted", "true", "--storage", workspace]]) {
            const result = spawnSync(process.execPath, [...args, ...extra], options);
            assert.equal(result.status, 1);
            assert.match(result.stderr.toString(), /Trusted project|outside the project/);
        }
        const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
        proc = spawn(process.execPath, [...args, "--trusted", "true"], {
            ...options,
            stdio: ["pipe", "pipe", "inherit"]
        });
        const exit = once(proc, "exit");
        const send = (msg) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
        let ready = false;
        let views = false;
        for await (const line of createInterface({ input: proc.stdout })) {
            const msg = JSON.parse(line);
            if (msg.method === "host.ready") {
                assert.equal(msg.params.version, version);
                assert.ok(msg.params.commands.includes("mcu-vscode.folderDownload"));
                ready = true;
                send({ id: 1, method: "host.listViews" });
            } else if (msg.method && msg.id != null) {
                send({ id: msg.id, result: null });
            } else if (msg.id === 1) {
                assert.ok(msg.result.some((view) => view.viewId === "mcu-vscode.mainView"));
                views = true;
                send({ id: 2, method: "host.shutdown" });
            }
        }
        assert.equal((await exit)[0], 0);
        assert.ok(ready && views);
        assert.ok(!fs.existsSync(path.join(workspace, ".emberprobe-clion")));
        console.log("CLion runtime trust, startup and shutdown passed");
    } finally {
        if (proc && proc.exitCode === null) proc.kill();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

if (require.main === module) run(path.resolve(process.argv[2]));
module.exports = { run };
