"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { downloadAndUnzipVSCode } = require("@vscode/test-electron");

const pinnedVersion = "1.147.0";

function installedCode(env, platform, exists) {
    const candidates = [];
    if (platform === "win32") {
        const { join, isAbsolute, basename } = path.win32;
        for (const entry of (env.PATH || "").split(";")) {
            const dir = entry.replace(/^"|"$/g, "");
            if (isAbsolute(dir) && basename(dir).toLowerCase() === "bin" && exists(join(dir, "code.cmd"))) {
                candidates.push(join(dir, "..", "Code.exe"));
            }
        }
        if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe"));
        if (env.ProgramFiles) candidates.push(join(env.ProgramFiles, "Microsoft VS Code", "Code.exe"));
    } else if (platform === "darwin") {
        const app = "Visual Studio Code.app/Contents/MacOS/Electron";
        candidates.push("/Applications/" + app, path.join(os.homedir(), "Applications", app));
    } else {
        candidates.push("/usr/share/code/code", "/usr/local/share/code/code", "/snap/code/current/usr/share/code/code");
    }
    return candidates.find(exists);
}

async function resolveVSCode({
    env = process.env,
    platform = process.platform,
    exists = (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile(),
    download = downloadAndUnzipVSCode,
    cachePath = path.join(os.homedir(), ".cache", "emberprobe", "vscode")
} = {}) {
    const version = env.CI ? pinnedVersion : env.EMBERPROBE_VSCODE_VERSION;
    if (version && !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected EMBERPROBE_VSCODE_VERSION=x.y.z");
    let executable = !version && installedCode(env, platform, exists);
    if (!executable) {
        fs.mkdirSync(cachePath, { recursive: true });
        executable = await download({ version: version || pinnedVersion, cachePath });
    }
    console.log("VS Code test host:", executable);
    return executable;
}

module.exports = { resolveVSCode };
