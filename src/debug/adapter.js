"use strict";
const { EmberDebugSession } = require("./session");
const mode = process.argv.find((arg) => arg.startsWith("--emberprobe-mode="))?.slice("--emberprobe-mode=".length);
class ConfiguredDebugSession extends EmberDebugSession {
    constructor() {
        super({ mode });
    }
}
EmberDebugSession.run(ConfiguredDebugSession);
