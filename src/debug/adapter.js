"use strict";
const { EmberDebugSession } = require("./session");
const mode = process.argv.find((arg) => arg.startsWith("--emberprobe-mode="))?.slice("--emberprobe-mode=".length);
const capabilities = {
    dataBreakpoints: !process.argv.includes("--emberprobe-no-data-breakpoints"),
    rtos: !process.argv.includes("--emberprobe-no-rtos"),
    supportsRestart: !process.argv.includes("--emberprobe-no-restart")
};
class ConfiguredDebugSession extends EmberDebugSession {
    constructor() {
        super({ mode, capabilities });
    }
}
EmberDebugSession.run(ConfiguredDebugSession);
