"use strict";
const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { deploymentFixture } = require("./helpers/deployment-fixture");
const { DeploymentService } = require("../src/services/deploymentService");
const { FlashAuthorization } = require("../src/flashAuthorization");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { create } = require("../src/webview/sidebar/deploymentCard");

(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "deployment-service-"));
    const values = new Map();
    const state = {
        get: (key, fallback) => (values.has(key) ? values.get(key) : fallback),
        update: async (key, value) => {
            if (value === undefined) values.delete(key);
            else values.set(key, value);
        }
    };
    let prepares = 0,
        runs = 0;
    const posted = [];
    const coordinator = new ProbeCoordinator();
    const authorization = new FlashAuthorization({ storage: state });
    const service = new DeploymentService({
        state,
        root: () => root,
        coordinator,
        authorization,
        post: (message) => posted.push(message),
        request: () => ({
            executable: "openocd",
            openocd: "openocd",
            target: "stm32h7x.cfg",
            probe: "stlink.cfg",
            transport: "swd",
            probeSerial: "SERIAL123"
        }),
        prepare: async (request) => {
            prepares++;
            return request;
        },
        run: async (options) => {
            runs++;
            assert(options.buildCommands().some((command) => command.includes("EP_DEPLOY_OK")));
            for (const line of [
                "EP_DEPLOY_STAGE=erase",
                "EP_DEPLOY_VERIFIED=app",
                "EP_DEPLOY_OK",
                "EP_DEPLOY_STATE=running"
            ])
                options.onLine(line);
            return { exitCode: 0, openocdTail: [] };
        }
    });
    try {
        await scenario("Offline selection and planning never prepare a probe", async () => {
            assert.deepStrictEqual(await service.status(), { profiles: [], selected: "" });
            await deploymentFixture(root);
            await service.select("qspi-copy");
            assert.strictEqual(service.selected, "qspi-copy");
            assert.strictEqual((await service.plan()).images[0].id, "app");
            assert.strictEqual(prepares, 0);
            assert(posted.some((message) => message.type === "deploymentStatus"));
        });
        await scenario("One-time permission binds the full layout and cannot authorize a wider scope", async () => {
            const first = await service.authorize({ profile: "qspi-copy" });
            assert(first.confirmationRequired);
            assert.strictEqual(first.deployment.scope, "application");
            await assert.rejects(
                service.execute({ profile: "qspi-copy", scope: "all", confirmationId: first.confirmationId }),
                { code: "FLASH_CONFIRMATION_INVALID" }
            );
            assert.strictEqual(runs, 0);
            const second = await service.authorize({ profile: "qspi-copy" });
            const result = await service.execute({
                profile: "qspi-copy",
                confirmationId: second.confirmationId,
                remember: true
            });
            assert.strictEqual(result.images[0].status, "verified");
            assert.strictEqual(runs, 1);
            assert((await service.authorize({ profile: "qspi-copy" })).authorized);
        });
        await scenario("Verification requires separate permission and debug snapshots are released", async () => {
            const verification = await service.authorize({ profile: "qspi-copy", operation: "flash.verify" });
            assert.deepStrictEqual(verification.choices, ["once", "deny"]);
            const debug = await service.prepareDebug("qspi-copy", "application", root);
            assert((await fs.stat(debug.snapshot.runtime)).isFile());
            await service.releaseDebug(debug.key);
            await assert.rejects(fs.stat(debug.snapshot.runtime), { code: "ENOENT" });
            await service.prepareDebug("qspi-copy", "application", root);
            await service.dispose();
            assert.strictEqual(service.debugSnapshots.size, 0);
            await service.select("");
            await assert.rejects(service.plan(), /Select/);
            await assert.rejects(service.uiAction("invalid"), /Unknown/);
        });
        await scenario("Sidebar exposes separate application and complete deployment actions", () => {
            const notices = [],
                uiState = {};
            const card = create({ api: { setState() {} }, uiState, setNotice: (...args) => notices.push(args) });
            card.routes.deploymentStatus({
                selected: "qspi-copy",
                plan: {
                    profile: "qspi-copy",
                    startup: { mode: "bootloader" },
                    images: [{ id: "app", ranges: [{ address: "0x90000000" }] }]
                }
            });
            assert.deepStrictEqual(
                notices[0][2].actions.map((action) => action.message.action),
                ["select", "refresh", "application", "all", "open"]
            );
            card.render();
            assert(uiState.deployment.selected);
        });
    } finally {
        await service.dispose();
        await fs.rm(root, { recursive: true, force: true });
    }
    console.log("Deployment service authorization, selection and sidebar actions passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
