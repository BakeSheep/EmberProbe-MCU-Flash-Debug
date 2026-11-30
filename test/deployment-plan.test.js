"use strict";
const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { deploymentFixture } = require("./helpers/deployment-fixture");
const { loadDeploymentPlan, publicPlan } = require("../src/services/deploymentPlan");
const { fingerprint, trustFingerprint } = require("../src/flashAuthorization");

(async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "deployment-plan-"));
    try {
        const fixture = await deploymentFixture(root);
        const plan = () => loadDeploymentPlan(root, "qspi-copy");
        await scenario("Default application update protects bootloader and validates packed LMA bytes", async () => {
            const application = await plan();
            assert.deepStrictEqual(
                application.images.map((image) => image.id),
                ["app"]
            );
            assert.strictEqual(application.startup.mode, "bootloader");
            assert.strictEqual(publicPlan(application).protectedPartitions[0].id, "boot");
            const all = await loadDeploymentPlan(root, "qspi-copy", "all");
            assert.strictEqual(all.images.length, 2);
            assert.notStrictEqual(application.digest, all.digest);
            assert(!JSON.stringify(publicPlan(application)).includes('"type":"Buffer"'));
        });
        await scenario("Bind authorization to layout/config content while permitting same-path rebuilds", async () => {
            const original = await plan();
            const identity = (deployment) => ({
                elf: { path: deployment.runtime.file, sha256: deployment.runtime.sha256 },
                target: "stm32h7x.cfg",
                probe: "cmsis-dap.cfg",
                openocd: "openocd",
                transport: "swd",
                probeSerial: "123",
                deployment: publicPlan(deployment)
            });
            const first = identity(original);
            const remapped = structuredClone(first);
            remapped.deployment.mappings[0].storageAddress += 4;
            assert.notStrictEqual(trustFingerprint(first), trustFingerprint(remapped));
            const changed = structuredClone(first);
            changed.deployment.digest = "changed";
            changed.deployment.images[0].sha256 = "b".repeat(64);
            assert.notStrictEqual(fingerprint(first), fingerprint(changed));
            assert.strictEqual(trustFingerprint(first), trustFingerprint(changed));
            changed.deployment.configFiles[0].sha256 = "c".repeat(64);
            assert.notStrictEqual(trustFingerprint(first), trustFingerprint(changed));
        });
        await scenario("Refuse stale application BIN, missing mapping and RAM-only flash artifacts", async () => {
            await fs.writeFile(path.join(root, "application.bin"), Buffer.alloc(40));
            await assert.rejects(plan(), { code: "DEPLOYMENT_RUNTIME_MISMATCH" });
            await fs.writeFile(path.join(root, "application.bin"), Buffer.concat([fixture.code, fixture.data]));
            fixture.profile.runtime.mappings = [];
            await fixture.save();
            await assert.rejects(plan(), /explicit storage mappings/);
            fixture.profile.runtime.mappings = [
                { image: "app", storageAddress: "0x90000000", loadAddress: "0x24000000", size: 40 }
            ];
            fixture.profile.images[1] = { id: "app", role: "application", partition: "qspi", file: "runtime.elf" };
            await fixture.save();
            await assert.rejects(plan(), { code: "DEPLOYMENT_NOT_FLASH" });
        });
        await scenario("Reject workspace escapes, malformed profiles and unknown layout fields", async () => {
            fixture.profile.images[1] = {
                id: "app",
                role: "application",
                partition: "qspi",
                file: "application.bin",
                address: "0x90000000"
            };
            fixture.profile.unknown = true;
            await fixture.save();
            await assert.rejects(plan(), /properties/);
            delete fixture.profile.unknown;
            fixture.profile.partitions[1].address = "0x08000000";
            await fixture.save();
            await assert.rejects(plan(), /overlap/);
            await assert.rejects(loadDeploymentPlan(root, "missing"), /not found/);
            await assert.rejects(loadDeploymentPlan(root, "qspi-copy", "erase-all"), /scope/);
        });
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
    console.log("Deployment planning, provenance and authorization binding passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
