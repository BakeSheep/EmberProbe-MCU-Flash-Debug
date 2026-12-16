"use strict";
const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { runTests, resolveCliPathFromVSCodeExecutablePath } = require("@vscode/test-electron");
const { execFileSync } = require("child_process");
const { resolveVSCode } = require("../helpers/vscode-host");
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
        const vscodeExecutablePath = await resolveVSCode();
        // runVSCodeCommand always downloads its own host. Use the selected installation's CLI.
        const cli = resolveCliPathFromVSCodeExecutablePath(vscodeExecutablePath);
        const args = ["--install-extension", vsix, "--force", ...profileArgs];
        if (process.platform === "win32") {
            // Follow code.cmd's versioned CLI path without passing user paths through cmd.exe.
            const launcher = await fs.readFile(cli, "utf8");
            const entry = launcher.match(/(?:[a-f0-9]{10}\\)?resources\\app\\out\\cli\.js/i);
            if (!entry) throw new Error("Cannot locate VS Code CLI in " + cli);
            if (launcher.includes("--ms-enable-electron-run-as-node")) args.unshift("--ms-enable-electron-run-as-node");
            execFileSync(vscodeExecutablePath, [path.join(path.dirname(vscodeExecutablePath), entry[0]), ...args], {
                env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", VSCODE_DEV: "" },
                stdio: "inherit"
            });
        } else {
            execFileSync(cli, args, { stdio: "inherit" });
        }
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
