"use strict";
const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");
const { promisify } = require("util");
const exec = promisify(execFile);

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, any>} [details]
 * @returns {Error & {
 *   code: string,
 *   category: string,
 *   retryable: boolean,
 *   details: Record<string, any>,
 *   hint?: string,
 *   likelyCause: string,
 *   suggestedActions: string[]
 * }}
 */
function failure(code, message, details = {}) {
    return Object.assign(new Error(message), {
        code,
        category: "configuration",
        retryable: false,
        details,
        likelyCause: message,
        suggestedActions: [
            "Review the CubeMX diagnostic and retained generation files. Resolve the reported issue before preparing again; do not automatically repeat a write."
        ]
    });
}
function inside(root, file) {
    const relative = path.relative(root, file);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}
function supportedPlatform(platform = process.platform) {
    return platform === "win32" || platform === "linux";
}
function executableName(platform) {
    return platform === "win32" ? "STM32CubeMX.exe" : "STM32CubeMX";
}
function cubeMxCommand(tool, mode, script) {
    const args = mode === "-q" ? ["-w", mode, script] : [mode, script];
    return tool.platform === "linux"
        ? { command: tool.executable, args }
        : { command: tool.java, args: ["-jar", tool.executable, ...args] };
}
async function readUpdater(home, platform = process.platform) {
    if (!home) return null;
    const file = path.join(home, ".stm32cubemx", "plugins", "updater", "updater.ini");
    const text = await fs.readFile(file, "utf8").catch(() => "");
    const properties = Object.fromEntries(
        text
            .replace(/^\uFEFF/, "")
            .split(/\r?\n/)
            .filter((line) => /^\s*(SoftwarePath|SoftVersion)\s*=/.test(line))
            .map((line) => {
                const index = line.indexOf("=");
                return [
                    line.slice(0, index).trim(),
                    line
                        .slice(index + 1)
                        .trim()
                        .replace(/^"(.*)"$/, "$1")
                ];
            })
    );
    const location = properties.SoftwarePath;
    if (!location || !path.isAbsolute(location)) return null;
    return {
        executable: (await fs.stat(location).catch(() => null))?.isFile()
            ? location
            : path.join(location, executableName(platform)),
        version: properties.SoftVersion?.match(/^(?:MX\.)?(\d+\.\d+\.\d+)(?:[-\w.]*)$/)?.[1] || "",
        source: file
    };
}
async function installation(executable, options = {}) {
    const platform = options.platform || process.platform;
    if (!supportedPlatform(platform)) throw failure("CUBEMX_PLATFORM_UNSUPPORTED", "CubeMX supports Windows and Linux");
    if (typeof executable !== "string" || !path.isAbsolute(executable) || /[\r\n"]/.test(executable))
        throw failure("CUBEMX_PATH_INVALID", "Select an absolute CubeMX executable path");
    const file = await fs.realpath(executable);
    const name = path.basename(file);
    if (
        (platform === "win32" ? name.toLowerCase() !== "stm32cubemx.exe" : name !== "STM32CubeMX") ||
        !(await fs.stat(file)).isFile()
    )
        throw failure("CUBEMX_PATH_INVALID", `Expected ${executableName(platform)}`);
    if (platform === "linux") await fs.access(file, fs.constants.X_OK);
    const directory = path.dirname(file);
    const java = path.join(directory, "jre", "bin", platform === "win32" ? "java.exe" : "java");
    try {
        if (!(await fs.stat(java)).isFile()) throw new Error("Not a file");
        if (platform === "linux") await fs.access(java, fs.constants.X_OK);
    } catch {
        throw failure("CUBEMX_JAVA_MISSING", "CubeMX bundled Java is missing or not executable");
    }
    let version = "";
    for (const name of ["version.xml", "db/version.xml"]) {
        const xml = await fs.readFile(path.join(directory, name), "utf8").catch(() => "");
        const match = xml.match(/(?:Version|version)[^\d]{0,30}(\d+\.\d+\.\d+)/);
        if (match) {
            version = match[1];
            break;
        }
    }
    if (!version) {
        const updater = options.updater === undefined ? await readUpdater(os.homedir(), platform) : options.updater;
        if (updater) {
            const recorded = await fs.realpath(updater.executable).catch(() => "");
            if (platform === "win32" ? recorded.toLowerCase() === file.toLowerCase() : recorded === file)
                version = updater.version;
        }
    }
    const stat = await fs.stat(file);
    return { executable: file, java, platform, version, size: stat.size, modified: stat.mtimeMs };
}
async function discover(options = {}) {
    const platform = options.platform || process.platform;
    if (!supportedPlatform(platform)) return null;
    const env = options.env || process.env;
    const home = (platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME) || (options.env ? "" : os.homedir());
    const roots =
        options.roots ||
        (platform === "win32"
            ? [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA, "C:\\ST"].filter(Boolean)
            : [
                  home,
                  home && path.join(home, ".local", "share"),
                  "/opt",
                  "/usr/local",
                  "/usr/local/STMicroelectronics"
              ].filter(Boolean));
    const name = executableName(platform);
    const candidates = new Set();
    const updater = await readUpdater(home, platform);
    if (updater) candidates.add(updater.executable);
    for (const candidate of options.hints || [])
        if (typeof candidate === "string" && candidate.trim()) candidates.add(candidate.trim());
    for (const root of roots) {
        candidates.add(path.join(root, "STMicroelectronics", "STM32Cube", "STM32CubeMX", name));
        candidates.add(path.join(root, "STM32CubeMX", name));
        for (const entry of await fs.readdir(root, { withFileTypes: true }).catch(() => []))
            if (entry.isDirectory() && /^STM32CubeMX/i.test(entry.name))
                candidates.add(path.join(root, entry.name, name));
    }
    for (const directory of (env.PATH || "").split(path.delimiter).filter(Boolean))
        candidates.add(path.join(directory, name));
    const run = options.exec || exec;
    for (const key of platform === "win32"
        ? [
              "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
              "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
              "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
          ]
        : []) {
        const result = await run("reg.exe", ["query", key, "/s"], {
            timeout: 3000,
            windowsHide: true
        }).catch(() => ({ stdout: "" }));
        for (const section of result.stdout.split(/(?=HKEY_)/)) {
            if (!/STM32CubeMX/i.test(section)) continue;
            for (const match of section.matchAll(/InstallLocation\s+REG_\w+\s+(.+)/g))
                candidates.add(path.join(match[1].trim(), name));
        }
    }
    const installs = (
        await Promise.all(
            [...candidates].map((candidate) => installation(candidate, { updater, platform }).catch(() => null))
        )
    ).filter(Boolean);
    installs.sort(
        (a, b) =>
            b.version.localeCompare(a.version, "en", { numeric: true }) || a.executable.localeCompare(b.executable)
    );
    return installs[0] || null;
}
async function workspaceIoc(vscode, value) {
    if (!value) return "";
    const roots = vscode.workspace.workspaceFolders || [];
    const resolved = path.resolve(roots[0]?.uri.fsPath || ".", value);
    const file = await fs.realpath(resolved).catch((error) => {
        if (error?.code === "ENOENT") {
            throw failure("FILE_NOT_FOUND", `File does not exist: ${resolved}`, { path: resolved });
        }
        throw error;
    });
    const realRoots = await Promise.all(roots.map((root) => fs.realpath(root.uri.fsPath)));
    if (!realRoots.some((root) => inside(root, file)))
        throw failure("PATH_OUTSIDE_WORKSPACE", ".ioc must be inside a workspace");
    if (![".ioc", ".ioc2"].includes(path.extname(file).toLowerCase()) || !(await fs.stat(file)).isFile())
        throw failure("INVALID_FILE_TYPE", "Select an existing .ioc or .ioc2 file");
    return file;
}
module.exports = {
    failure,
    inside,
    installation,
    discover,
    workspaceIoc,
    readUpdater,
    supportedPlatform,
    cubeMxCommand
};
