"use strict";
const assert = require("assert");
const fs = require("fs/promises");
const path = require("path");
const { promisify } = require("util");
const execFile = promisify(require("child_process").execFile);
const vscode = require("vscode");

async function run() {
    const extension = vscode.extensions.getExtension(process.env.EMBERPROBE_TEST_EXTENSION_ID);
    assert(extension, "The VSIX must be installed in the isolated profile");
    const { debugTestProvider } = await extension.activate();
    assert(debugTestProvider);
    const native = debugTestProvider._nativeSamplingService;
    const cwd = extension.extensionPath;
    const executable = await native.resolveExecutable({}, cwd);
    const version = await execFile(executable, ["--version"], { timeout: 10000, windowsHide: true });
    assert.match(version.stdout, /protocol=1 probe-rs=0\.32\.0/);
    const manifest = path.join(path.dirname(executable), "manifest.json");
    const valid = await fs.readFile(manifest);
    try {
        await fs.writeFile(manifest, valid.toString().replace(/"sha256"\s*:\s*"[\da-f]+"/, '"sha256":"invalid"'));
        await assert.rejects(native.resolveExecutable({}, cwd), { code: "PROBE_RS_PACKAGE_INVALID" });
    } finally {
        await fs.writeFile(manifest, valid);
    }
    const absent = executable + ".smoke-missing";
    try {
        await fs.rename(executable, absent);
        assert.equal(native.helperIssue({ get: (_key, fallback) => fallback }, cwd), "backend.helperUnavailable");
        await assert.rejects(native.resolveExecutable({}, cwd), { code: "PROBE_RS_NOT_INSTALLED" });
    } finally {
        await fs.rename(absent, executable);
    }
    console.log("Installed VSIX: extension startup, helper protocol, integrity and missing-package diagnostic passed");
}

module.exports = { run };
