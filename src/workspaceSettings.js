"use strict";

const { contributes } = require("../package.json");

const SETTINGS = Object.freeze(
    Object.fromEntries(
        contributes.configuration.flatMap(({ properties }) =>
            Object.entries(properties)
                .filter(([key]) => key !== "emberprobe.trustedExternalFlash")
                .map(([key, definition]) => [key.slice("emberprobe.".length), definition])
        )
    )
);

function settingSchema(definition) {
    const { order, scope, default: defaultValue, markdownDescription, enumDescriptions, ...schema } = definition;
    if (markdownDescription) schema.description = markdownDescription;
    if (schema.properties) {
        schema.properties = Object.fromEntries(
            Object.entries(schema.properties).map(([key, value]) => [key, settingSchema(value)])
        );
        schema.additionalProperties = false;
    }
    if (schema.items) schema.items = settingSchema(schema.items);
    if (schema.oneOf) schema.oneOf = schema.oneOf.map(settingSchema);
    if (schema.type === "string" && !schema.enum) {
        schema.maxLength = 4096;
        schema.pattern = "^[^\\u0000-\\u001f\\u007f\\u202a-\\u202e\\u2066-\\u2069]*$";
    }
    if (schema.type === "object" && schema.additionalProperties === undefined) schema.additionalProperties = false;
    return schema;
}

const SETTING_SCHEMAS = Object.freeze(
    Object.fromEntries(Object.entries(SETTINGS).map(([key, definition]) => [key, settingSchema(definition)]))
);
SETTING_SCHEMAS.tclPort.type = "integer";
Object.assign(SETTING_SCHEMAS.tclPort, { minimum: 1, maximum: 65535 });

const HOST_CONFIRMATION_KEYS = new Set([
    "openocdPath",
    "gdbPath",
    "armToolchainPath",
    "armToolchainPrefix",
    "objdumpPath",
    "cubemxPath",
    "cubemx2Path",
    "prettyPrintingMode",
    "prettyPrinterFiles",
    "rtt.logFile.enabled",
    "rtt.logFile.directory",
    "rtt.logFile.maxBytes",
    "rtt.logFile.raw",
    "experimental.externalGdb.enabled",
    "experimental.externalGdb.target",
    "experimental.externalGdb.connectionMode",
    "xrdap.spec",
    "nearDap.mode",
    "nearDap.port",
    "nearDap.peer",
    "nearDap.peerSave",
    "nearDap.wifiHost",
    "nearDap.memoryAp"
]);

const AGENT_FORBIDDEN_KEYS = new Set([
    "trustedExternalFlash",
    "backend",
    "samplingBackend",
    "probeRsChip",
    "probeRsNativePath",
    "probeRsTargetDescription"
]);

module.exports = { SETTINGS, SETTING_SCHEMAS, HOST_CONFIRMATION_KEYS, AGENT_FORBIDDEN_KEYS };
