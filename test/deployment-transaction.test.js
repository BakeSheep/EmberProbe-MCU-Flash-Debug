"use strict";
const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { deploymentFixture } = require("./helpers/deployment-fixture");
const { loadDeploymentPlan } = require("../src/services/deploymentPlan");
const { snapshotDeployment, transactionCommand, runDeployment } = require("../src/services/deploymentTransaction");

(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "deployment-transaction-"));
    try {
        await deploymentFixture(root);
        const plan = await loadDeploymentPlan(root, "qspi-copy");
        await scenario("Freeze every file and combine writes before verifying application bytes", async () => {
            const snapshot = await snapshotDeployment(plan);
            try {
                await fs.writeFile(path.join(root, "application.bin"), Buffer.alloc(40));
                assert((await fs.readFile(snapshot.files[0].file)).equals(plan.images[0].bytes));
                const command = transactionCommand(plan, snapshot);
                assert(command.indexOf("preflight_ok") < command.indexOf("flash erase_sector"));
                assert.strictEqual((command.match(/flash write_image/g) || []).length, 1);
                assert(!command.includes("write_image erase"));
                assert(command.indexOf("-work-area-size 0") < command.indexOf("verify_image"));
                assert(command.includes("DEPLOYMENT_ERASE_PROTECTED"));
                assert(command.includes("DEPLOYMENT_GEOMETRY_UNKNOWN"));
                assert(command.includes("DEPLOYMENT_BANK_MISSING"));
                const verify = transactionCommand(plan, snapshot, { verifyOnly: true });
                assert(!verify.includes("flash erase_sector") && !verify.includes("flash write_image"));
                const connected = transactionCommand(plan, snapshot, { stayConnected: true, keepHalted: true });
                assert(!connected.includes("shutdown") && !connected.includes("reset run"));
            } finally {
                await snapshot.dispose();
            }
        });
        await scenario("Report progress and per-image verification only after confirmed completion", async () => {
            const result = await runDeployment(
                plan,
                {},
                {
                    run: async (options) => {
                        const commands = options.buildCommands();
                        assert(commands[0].includes("-work-area-backup 1"));
                        for (const line of [
                            "EP_DEPLOY_STAGE=erase",
                            "EP_DEPLOY_STAGE=write",
                            "EP_DEPLOY_STAGE=verify",
                            "EP_DEPLOY_VERIFIED=app",
                            "EP_DEPLOY_OK",
                            "EP_DEPLOY_STATE=running"
                        ])
                            options.onLine(line);
                        return { exitCode: 0, openocdTail: [] };
                    }
                }
            );
            assert(result.verified && result.writesStarted);
            assert.strictEqual(result.images[0].status, "verified");
            assert.strictEqual(result.targetState, "running");
        });
        await scenario("Never claim success on layout failure, partial writes or timeout", async () => {
            for (const [stage, error, written] of [
                ["preflight", "DEPLOYMENT_BANK_MISSING", false],
                ["verify", "checksum mismatch", true]
            ]) {
                await assert.rejects(
                    runDeployment(
                        plan,
                        {},
                        {
                            run: async (options) => {
                                if (written) options.onLine("EP_DEPLOY_STAGE=erase");
                                options.onLine(`EP_DEPLOY_STAGE=${stage}`);
                                options.onLine(`EP_DEPLOY_ERROR=${error}`);
                                options.onLine("EP_DEPLOY_STATE=halted");
                                return { exitCode: 1, openocdTail: [error] };
                            }
                        }
                    ),
                    (failure) =>
                        failure.details.writesStarted === written &&
                        failure.details.targetState === "halted" &&
                        failure.details.images[0].status === (written ? "unknown" : "pending")
                );
            }
            await assert.rejects(
                runDeployment(
                    plan,
                    {},
                    {
                        run: async () => {
                            throw Object.assign(new Error("timeout"), { code: "OPENOCD_TIMEOUT" });
                        }
                    }
                ),
                (error) => error.code === "OPENOCD_TIMEOUT" && error.details.targetState === "unknown"
            );
        });
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
    console.log("Deployment snapshots, transaction ordering and failure reporting passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
