"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { scenario } = require("./helpers/scenario");
const { resolveVSCode } = require("./helpers/vscode-host");

async function main() {
    const installation = "D:\\Apps\\Microsoft VS Code";
    const env = { PATH: installation + "\\bin" };
    const local = {
        env,
        platform: "win32",
        exists: (file) => [installation + "\\bin\\code.cmd", installation + "\\Code.exe"].includes(file),
        download: () => assert.fail("unexpected download")
    };
    await scenario("find the local Windows installation through the CLI", async () => {
        assert.equal(await resolveVSCode(local), installation + "\\Code.exe");
    });
    await scenario("use a shared cache for a missing host, pinned CI or an explicit version", async () => {
        const download = ({ version, cachePath }) => {
            assert.equal(cachePath, path.join(os.homedir(), ".cache", "emberprobe", "vscode"));
            return version;
        };
        const options = { ...local, download };
        assert.equal(await resolveVSCode({ ...options, exists: () => false }), "1.147.0");
        const override = { ...env, EMBERPROBE_VSCODE_VERSION: "1.85.2" };
        assert.equal(await resolveVSCode({ ...options, env: override }), "1.85.2");
        assert.equal(await resolveVSCode({ ...options, env: { ...override, CI: "true" } }), "1.147.0");
    });
    await scenario("create missing parent directories before downloading into the cache", async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-vscode-host-"));
        const nestedCache = path.join(root, "missing", "emberprobe", "vscode");
        try {
            const result = await resolveVSCode({
                ...local,
                env: { CI: "true" },
                cachePath: nestedCache,
                download: ({ version, cachePath }) => {
                    assert.equal(cachePath, nestedCache);
                    assert.ok(fs.statSync(cachePath).isDirectory());
                    return version;
                }
            });
            assert.equal(result, "1.147.0");
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
    await scenario("reject malformed versions before launching or downloading", async () => {
        await assert.rejects(resolveVSCode({ ...local, env: { EMBERPROBE_VSCODE_VERSION: "../bad" } }), /x.y.z/);
    });
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
