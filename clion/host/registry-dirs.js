"use strict";

const path = require("node:path");

// PathManager.getSystemPath() varies by platform and CLion version.
module.exports = function clionRegistryDirs({ env, platform, home, listDir, registryDir }) {
    let bases;
    if (platform === "win32") {
        bases = [
            env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
            env.APPDATA || path.join(home, "AppData", "Roaming")
        ];
    } else if (platform === "darwin") {
        bases = [path.join(home, "Library", "Caches"), path.join(home, "Library", "Application Support")];
    } else {
        bases = [
            env.XDG_CACHE_HOME || path.join(home, ".cache"),
            env.XDG_DATA_HOME || path.join(home, ".local", "share"),
            env.XDG_CONFIG_HOME || path.join(home, ".config")
        ];
    }
    const dirs = [];
    for (const base of bases) {
        if (!path.isAbsolute(base)) continue;
        const root = path.join(base, "JetBrains");
        for (const entry of listDir(root)) {
            if (entry.isDirectory() && /^CLion/i.test(entry.name)) {
                dirs.push(path.join(root, entry.name, "emberprobe", registryDir));
            }
        }
    }
    return dirs;
};
