"use strict";
const { call } = require("./agent-client");

async function deploymentCommand(options, plan, verify = false) {
    const operation = verify ? "flash.verify" : "flash.execute";
    const params = { profile: plan.profile, scope: plan.scope };
    for (const [option, key] of [
        ["target", "target"],
        ["probe", "probe"],
        ["transport", "transport"],
        ["probe-serial", "probeSerial"],
        ["adapter-speed-khz", "adapterSpeedKhz"],
        ["openocd", "openocd"]
    ]) {
        if (options[option] !== undefined) params[key] = options[option];
    }
    const authorization = options["confirmation-id"]
        ? { authorized: true }
        : await call(options.workspace, "flash.authorize", { ...params, operation });
    if (!options.execute || !authorization.authorized) return { ...plan, authorization };
    return call(
        options.workspace,
        operation,
        {
            ...params,
            ...(options["confirmation-id"] ? { confirmationId: options["confirmation-id"] } : {}),
            ...(!verify && options.remember ? { remember: true } : {})
        },
        150000
    );
}

module.exports = { deploymentCommand };
