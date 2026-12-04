"use strict";
const assert = require("assert");
const { createHash } = require("crypto");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const execFile = promisify(require("child_process").execFile);
const vscode = require("vscode");
const { ProbeRsProcess } = require("../../src/probeRsProcess");
const { buildElf32 } = require("../helpers/elf-fixture");

async function checkOfflineFlashPlans(executable) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-packaged-flash-"));
    try {
        const elf = path.join(directory, "firmware.elf");
        const data = Buffer.from([1, 2, 3, 4]);
        const offset = 0x100;
        const probe = { vendorId: 0, productId: 0, serial: "", speedKhz: 1000, protocol: "swd" };
        for (const { chip, target, algorithm, address } of [
            { chip: "APM32E030F8P6", target: "APM32E030F8", algorithm: "apm32_f0_1k", address: 0x08000000 },
            { chip: "CH32F103C8U6", target: "CH32F103C8T6", algorithm: "ch32-v1-usr", address: 0x08000000 },
            { chip: "GD32F303ZGT6", target: "GD32F303ZG", algorithm: "gd32f303_dual", address: 0x0807fffe },
            { chip: "STM32C593RGT6", target: "STM32C593RGT6", algorithm: "stm32c59x", address: 0x0807fffe },
            { chip: "STM32C593RET6", address: 0x0807fffe }
        ]) {
            const image = buildElf32({
                sections: [{ name: ".text", addr: address, offset, data }],
                programHeaders: [{ paddr: address, offset, filesz: data.length }]
            });
            await fs.writeFile(elf, image);
            const helper = new ProbeRsProcess({ cwd: directory, nativeExecutable: executable });
            try {
                const plan = helper.start(
                    { chip, elf, elfSha256: createHash("sha256").update(image).digest("hex"), probe },
                    "flash.plan",
                    10000
                );
                if (target) {
                    const result = await plan;
                    assert.equal(result.chip, target);
                    assert.equal(result.algorithm, algorithm);
                    assert.equal(result.imageBytes, data.length);
                    assert.match(result.algorithmSha256, /^[a-f0-9]{64}$/);
                } else {
                    await assert.rejects(plan, { code: "PROBE_RS_FLASH_RANGE" });
                }
            } finally {
                assert.equal(await helper.stop(), true);
            }
        }
    } finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
}

async function run() {
    const extension = vscode.extensions.getExtension(process.env.EMBERPROBE_TEST_EXTENSION_ID);
    assert(extension, "The VSIX must be installed in the isolated profile");
    const { debugTestProvider } = await extension.activate();
    assert(debugTestProvider);
    const native = debugTestProvider._nativeSamplingService;
    const executable = await native.resolveExecutable({});
    const version = await execFile(executable, ["--version"], { timeout: 10000, windowsHide: true });
    assert.match(version.stdout, /protocol=1 probe-rs=0\.32\.0/);
    const chips = await native.listChips(extension.extensionPath);
    assert.ok(chips.find((chip) => chip.name === "STM32H750VB")?.packageVariants.includes("STM32H750VBTx"));
    for (const [name, orderCode] of [
        ["STM32C593RGT6", "STM32C593RGT6"],
        ["STM32C593RET6", "STM32C593RET6"],
        ["APM32E030F8", "APM32E030F8P6"],
        ["GD32F303ZG", "GD32F303ZGT6"],
        ["CH32F103C8T6", "CH32F103C8U6"]
    ]) {
        const matches = chips.filter((chip) => chip.name === orderCode || chip.packageVariants?.includes(orderCode));
        assert.deepEqual(
            matches.map((chip) => chip.name),
            [name],
            orderCode
        );
    }
    const notices = await fs.readFile(path.join(path.dirname(executable), "THIRD_PARTY_NOTICES.txt"), "utf8");
    assert.match(notices, /STM32C5 DFP 2\.1\.0[\s\S]*Copyright.*STMicroelectronics/);
    await checkOfflineFlashPlans(executable);
    const manifest = path.join(path.dirname(executable), "manifest.json");
    const valid = await fs.readFile(manifest);
    try {
        await fs.writeFile(manifest, valid.toString().replace(/"sha256"\s*:\s*"[\da-f]+"/, '"sha256":"invalid"'));
        await assert.rejects(native.resolveExecutable({}), { code: "PROBE_RS_PACKAGE_INVALID" });
    } finally {
        await fs.writeFile(manifest, valid);
    }
    const absent = executable + ".smoke-missing";
    try {
        await fs.rename(executable, absent);
        assert.equal(native.helperIssue({}), "backend.helperUnavailable");
        await assert.rejects(native.resolveExecutable({}), { code: "PROBE_RS_NOT_INSTALLED" });
    } finally {
        await fs.rename(absent, executable);
    }
    console.log(
        "Installed VSIX: extension startup, offline Flash plans, helper integrity and missing-package diagnostic passed"
    );
}

module.exports = { run };
