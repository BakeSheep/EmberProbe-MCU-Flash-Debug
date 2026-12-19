"use strict";

const execFileAsync = require("util").promisify(require("child_process").execFile);
const path = require("path");

async function runWifiScan(file, args) {
    const { stdout } = await execFileAsync(file, args, {
        windowsHide: true,
        timeout: 10000,
        maxBuffer: 512 * 1024,
        env: { ...process.env, LC_ALL: "C.UTF-8" }
    });
    return stdout;
}

/**
 * Scans nearby 2.4 GHz Wi-Fi networks using the extension host's OS radio utilities
 * (Linux `nmcli` or Windows `netsh wlan`). Returns an empty array if unavailable.
 * @param {{ platform?: string, run?: (file: string, args: string[]) => Promise<string> }} [options]
 * @returns {Promise<Array<{ ssid: string, signal: number, connected: boolean }>>}
 */
async function scanWifiNetworks({ platform = process.platform, run = runWifiScan } = {}) {
    const networks = new Map();
    function add(ssid, signal, connected = false) {
        if (
            !ssid ||
            Array.from(ssid).some((c) => c < " " || c === "\x7f" || c === "\uFFFD") ||
            Buffer.byteLength(ssid) > 32 ||
            signal > 100
        )
            return;
        const previous = networks.get(ssid);
        networks.set(ssid, {
            ssid,
            signal: Math.max(signal, previous?.signal || 0),
            connected: connected || !!previous?.connected
        });
    }

    try {
        if (platform === "linux") {
            // Keep SSID last so colons and backslashes remain literal, including leading/trailing spaces.
            const output = await run("nmcli", [
                "-t",
                "-e",
                "no",
                "-f",
                "IN-USE,FREQ,SIGNAL,SSID",
                "device",
                "wifi",
                "list",
                "--rescan",
                "yes"
            ]);
            for (const line of output.split(/\r?\n/)) {
                const row = /^([ *]?):(\d+) MHz:(\d{1,3}):(.*)$/.exec(line);
                if (row && +row[2] >= 2412 && +row[2] <= 2484) add(row[4], +row[3], row[1] === "*");
            }
        } else if (platform === "win32") {
            const output = await run(
                path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "netsh.exe"),
                ["wlan", "show", "networks", "mode=bssid"]
            );
            for (const group of output.split(/^[ \t]*SSID \d+\s*:\x20?/m).slice(1)) {
                const [ssid, ...radios] = group.split(/^[ \t]*BSSID \d+\s*:/m);
                for (const radio of radios) {
                    const channel = Number(/^\s*(?:Channel|频道|信道)\s*:\s*(\d+)\s*$/im.exec(radio)?.[1]);
                    const band = /:\s*([\d.,]+)\s*GHz/im.exec(radio)?.[1];
                    const signal = /:\s*(\d{1,3})\s*%/.exec(radio);
                    if (signal && channel >= 1 && channel <= 14 && (!band || band.replace(",", ".") === "2.4")) {
                        add(ssid.split(/\r?\n/, 1)[0], +signal[1]);
                    }
                }
            }
        }
    } catch {
        // Missing utilities, disabled radios and permission failures still allow manual entry.
        return [];
    }
    return [...networks.values()].sort((a, b) => Number(b.connected) - Number(a.connected) || b.signal - a.signal);
}

module.exports = { scanWifiNetworks };
