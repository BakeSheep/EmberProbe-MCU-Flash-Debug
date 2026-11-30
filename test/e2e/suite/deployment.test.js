"use strict";
const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const vscode = require("vscode");
const { deploymentFixture } = require("../../helpers/deployment-fixture");

async function run() {
    const extension = vscode.extensions.getExtension("BakeSheep.emberprobe");
    await extension.activate();
    const provider = extension.exports.debugTestProvider;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "deployment-extension-"));
    const originalRoot = provider._deploymentService.options.root;
    const originalPrepare = provider._deploymentService.options.prepare;
    const originalBind = provider._deploymentService.options.bindRuntime;
    const selected = provider._deploymentService.selected;
    try {
        await deploymentFixture(root);
        provider._deploymentService.options.root = () => root;
        provider._deploymentService.options.bindRuntime = async (file) =>
            assert.strictEqual(file, path.join(root, "runtime.elf"));
        provider._deploymentService.options.prepare = () => {
            throw new Error("Offline planning opened hardware");
        };
        const plan = await provider._agentService.call("deployment.plan", { profile: "qspi-copy" });
        assert.strictEqual(plan.scope, "application");
        assert.deepStrictEqual(
            plan.images.map((image) => image.id),
            ["app"]
        );
        assert.strictEqual(plan.protectedPartitions[0].role, "bootloader");
        const complete = await provider._agentService.call("deployment.plan", { profile: "qspi-copy", scope: "all" });
        assert.strictEqual(complete.images.length, 2);
        await provider._deploymentService.select("qspi-copy");
        assert.strictEqual(provider._configurationStore.snapshot().deploymentProfile, "qspi-copy");
        const debug = await provider._deploymentService.prepareDebug("qspi-copy", "application", root);
        assert((await fs.stat(debug.snapshot.runtime)).isFile());
        await provider._deploymentService.releaseDebug(debug.key);
        await assert.rejects(fs.stat(debug.snapshot.runtime), { code: "ENOENT" });
        const contribution = extension.packageJSON.contributes.debuggers.find((item) => item.type === "emberprobe");
        assert(contribution.configurationAttributes.launch.properties.deploymentProfile);
        console.log("Extension Host deployment route, selection, debug snapshots and schema passed");
    } finally {
        provider._deploymentService.options.root = originalRoot;
        provider._deploymentService.options.prepare = originalPrepare;
        provider._deploymentService.options.bindRuntime = originalBind;
        await provider._context.workspaceState.update("deployment.profile", selected || undefined);
        await fs.rm(root, { recursive: true, force: true });
    }
}
module.exports = { run };
