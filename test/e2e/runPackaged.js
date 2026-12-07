"use strict";
const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { downloadAndUnzipVSCode, runTests, runVSCodeCommand } = require("@vscode/test-electron");
const { verifyPlatformContents } = require("../../scripts/platform-vsix");
const { verifyVsix } = require("../../scripts/verify-probe-rs");

async function run(vsix, target) {
    const manifest = require("../../package.json");
    if (target) await verifyPlatformContents(vsix, target, manifest);
    await verifyVsix(vsix, undefined, false, target);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-packaged-"));
    const development = path.join(directory, "harness");
    const extensions = path.join(directory, "extensions");
    const userData = path.join(directory, "user-data");
    const profileArgs = ["--extensions-dir=" + extensions, "--user-data-dir=" + userData];
    try {
        await fs.mkdir(development);
        await fs.writeFile(
            path.join(development, "package.json"),
            JSON.stringify({
                name: "emberprobe-packaged-smoke",
                publisher: "emberprobe-tests",
                version: "0.0.1",
                engines: { vscode: "^1.85.0" }
            })
        );
        const vscodeExecutablePath = await downloadAndUnzipVSCode("1.147.0");
        await runVSCodeCommand(["--install-extension", vsix, "--force", ...profileArgs], { version: "1.147.0" });
        await runTests({
            vscodeExecutablePath,
            extensionDevelopmentPath: development,
            extensionTestsPath: path.resolve(__dirname, "packagedSmoke.js"),
            launchArgs: [...profileArgs, "--disable-gpu", "--skip-welcome", "--skip-release-notes"],
            extensionTestsEnv: {
                EMBERPROBE_E2E: "1",
                EMBERPROBE_TEST_EXTENSION_ID: manifest.publisher + "." + manifest.name
            }
        });
    } finally {
        await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
}

run(path.resolve(process.argv[2] || "dist/emberprobe.vsix"), process.argv[3]).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
