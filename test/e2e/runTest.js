"use strict";
const path = require("path");
const fs = require("fs/promises");
const { runTests } = require("@vscode/test-electron");
const { resolveVSCode } = require("../helpers/vscode-host");

(async () => {
    const root = path.resolve(__dirname, "../..");
    const userData = path.join(root, ".vscode-test", "e2e-user-data-" + process.pid);
    const extensions = path.join(root, ".vscode-test", "e2e-extensions-" + process.pid);
    const workspace = await fs.mkdtemp(path.join(require("os").tmpdir(), "emberprobe-e2e-"));
    try {
        await runTests({
            vscodeExecutablePath: await resolveVSCode(),
            extensionDevelopmentPath: root,
            extensionTestsPath: path.resolve(__dirname, "suite"),
            launchArgs: [
                workspace,
                "--user-data-dir=" + userData,
                "--extensions-dir=" + extensions,
                "--disable-extensions",
                "--disable-gpu",
                "--skip-welcome",
                "--skip-release-notes"
            ],
            extensionTestsEnv: {
                EMBERPROBE_E2E: "1"
            }
        });
    } catch (error) {
        console.error("Extension Host tests failed:", error);
        process.exitCode = 1;
        try {
            await fs.cp(path.join(userData, "logs"), path.join(root, "test-results", "e2e", "logs"), {
                recursive: true
            });
        } catch (logError) {
            if (logError.code !== "ENOENT") console.error("Cannot preserve VS Code logs:", logError);
        }
    } finally {
        for (const directory of [userData, extensions, workspace])
            await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
