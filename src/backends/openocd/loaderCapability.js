"use strict";
const path = require("path");
const { frontendConfiguration } = require("../../services/frontendSettings");
const { promisify } = require("util");
const { execFile } = require("child_process");
const { probeDefaultOpenOcd } = require("../../openocdChecker");

// Register a dummy bank to expose the driver's help without init, scripts, USB,
// user-provided arguments, loader execution or a connection to a target.
const commands = [
    "noinit",
    "adapter driver dummy",
    "jtag newtap fixture cpu -irlen 4",
    "target create fixture.cpu testee -chain-position fixture.cpu",
    "flash bank fixture.flash stldr 0x90000000 0 1 1 fixture.cpu",
    "help stldr set_loader",
    "shutdown"
];

async function checkStldr(vscode, context, run = promisify(execFile), requiredPath = undefined) {
    const workspace = vscode.workspace;
    if (workspace.isTrusted !== true) return false;
    const cfg = frontendConfiguration(vscode);
    const configured = cfg.get("openocdPath", "openocd");
    try {
        const bundled = await probeDefaultOpenOcd(configured, context, undefined);
        const executable = bundled?.found ? bundled.path : configured;
        if (
            (requiredPath !== undefined && (!bundled?.bundled || executable !== requiredPath)) ||
            !path.isAbsolute(executable) ||
            (!bundled?.found && cfg.inspect("openocdPath")?.globalValue !== executable) ||
            workspace.isTrusted !== true
        )
            return false;
        const { stdout, stderr } = await run(
            executable,
            commands.flatMap((command) => ["-c", command]),
            {
                cwd: path.dirname(executable),
                timeout: 4000,
                maxBuffer: 65536,
                windowsHide: true,
                shell: false,
                encoding: "utf8"
            }
        );
        return /^\s*stldr set_loader\s+bank_id\s+/m.test(stdout + "\n" + stderr);
    } catch {
        return false;
    }
}
module.exports = { checkStldr };
