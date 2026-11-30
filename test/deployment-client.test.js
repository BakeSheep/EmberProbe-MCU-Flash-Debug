"use strict";
const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { loadModule } = require("./helpers/load-module");

(async () => {
    const calls = [];
    let authorized = false;
    const { deploymentCommand } = loadModule("skills/_emberprobe/deployment-client.js", {
        "./agent-client": {
            call: async (...args) => {
                calls.push(args);
                return args[1] === "flash.authorize"
                    ? { authorized, confirmationRequired: !authorized }
                    : { verified: true };
            }
        }
    });
    const plan = { profile: "copy", scope: "application", ready: true };
    await scenario("Planning and denied authorization never execute a deployment", async () => {
        assert((await deploymentCommand({ workspace: "root" }, plan)).authorization.confirmationRequired);
        await deploymentCommand({ workspace: "root", execute: true }, plan);
        assert(calls.every((call) => call[1] === "flash.authorize"));
    });
    await scenario("Approved execution preserves scope, explicit connection and one-time confirmation", async () => {
        calls.length = 0;
        const result = await deploymentCommand(
            {
                workspace: "root",
                execute: true,
                "confirmation-id": "approved",
                target: "board.cfg",
                probe: "stlink.cfg",
                transport: "swd",
                "probe-serial": "001",
                "adapter-speed-khz": 2000,
                openocd: "openocd",
                remember: true
            },
            plan
        );
        assert(result.verified);
        assert.strictEqual(calls.length, 1);
        assert.deepStrictEqual(calls[0], [
            "root",
            "flash.execute",
            {
                profile: "copy",
                scope: "application",
                target: "board.cfg",
                probe: "stlink.cfg",
                transport: "swd",
                probeSerial: "001",
                adapterSpeedKhz: 2000,
                openocd: "openocd",
                confirmationId: "approved",
                remember: true
            },
            150000
        ]);
    });
    await scenario("An explicit full-access grant permits verify without remembering program permission", async () => {
        authorized = true;
        calls.length = 0;
        await deploymentCommand({ workspace: "root", execute: true, remember: true }, plan, true);
        assert.strictEqual(calls[0][2].operation, "flash.verify");
        assert.strictEqual(calls[1][1], "flash.verify");
        assert(!Object.hasOwn(calls[1][2], "remember"));
    });
    console.log("Deployment skill planning, explicit approval and connection propagation passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
