"use strict";
const { execFile } = require("child_process");

// POSIX callers must spawn the child in a private process group (detached: true).
function killTree(pid, platform, options = {}) {
    if (!pid) return Promise.resolve();
    if (platform === "win32")
        return /** @type {Promise<void>} */ (
            new Promise((resolve) =>
                (options.execFile || execFile)(
                    "taskkill",
                    ["/PID", String(pid), "/T", "/F"],
                    { windowsHide: true },
                    () => resolve()
                )
            )
        );
    try {
        (options.kill || process.kill)(-pid, "SIGKILL");
    } catch {
        // Already gone.
    }
    return Promise.resolve();
}

module.exports = { killTree };
