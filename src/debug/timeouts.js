"use strict";

const DEBUG_STARTUP_TIMEOUT_MS = 60000;
const DEBUG_DOWNLOAD_TIMEOUT_MS = 60000;
const TCP_DEBUG_DOWNLOAD_TIMEOUT_MS = 120000;
const DEBUG_STATE_WAIT_MS = 15000;
const DEBUG_MI_TIMEOUT_MS = 15000;
const TCP_DEBUG_MI_TIMEOUT_MS = 25000;
const DEBUG_TCP_REMOTE_TIMEOUT_S = 10;
// The default image can require a download, a CRC comparison and one slow retry.
const BOOSTED_DOWNLOAD_TRANSFERS = 3;

function debugDownloadTimeoutMs(config) {
    return config?.__emberprobeBackendKind === "tcp" ? TCP_DEBUG_DOWNLOAD_TIMEOUT_MS : DEBUG_DOWNLOAD_TIMEOUT_MS;
}

function debugMiTimeoutMs(config) {
    return config?.__emberprobeBackendKind === "tcp" ? TCP_DEBUG_MI_TIMEOUT_MS : DEBUG_MI_TIMEOUT_MS;
}

function tcpStartupTimeoutMs(transfers) {
    return DEBUG_STARTUP_TIMEOUT_MS + transfers * TCP_DEBUG_DOWNLOAD_TIMEOUT_MS;
}

function debugStartupTimeoutMs(config) {
    if (config?.__emberprobeBackendKind !== "tcp" || config.request === "attach") return DEBUG_STARTUP_TIMEOUT_MS;
    const transfers =
        config.loadFiles?.length ?? (config.__emberprobeDownloadSpeedKhz > 0 ? BOOSTED_DOWNLOAD_TRANSFERS : 1);
    return tcpStartupTimeoutMs(transfers);
}

module.exports = {
    DEBUG_STARTUP_TIMEOUT_MS,
    DEBUG_STATE_WAIT_MS,
    DEBUG_MI_TIMEOUT_MS,
    TCP_DEBUG_MI_TIMEOUT_MS,
    DEBUG_TCP_REMOTE_TIMEOUT_S,
    DEFAULT_IMAGE_START_AND_STATE_TIMEOUT_MS: tcpStartupTimeoutMs(BOOSTED_DOWNLOAD_TRANSFERS) + DEBUG_STATE_WAIT_MS,
    debugDownloadTimeoutMs,
    debugMiTimeoutMs,
    debugStartupTimeoutMs
};
