"use strict";
const fs = require("fs");
const crypto = require("crypto");
const { ProbeRsProcess } = require("../probeRsProcess");
const { FLASH_CHIPS, nativeFlashLimit } = require("./hardwareBackend");

const SHA256 = /^[a-f0-9]{64}$/;

function failure(code, message, i18nKey, details) {
    return Object.assign(new Error(message), { code, i18nKey, retryable: false, details });
}

async function executableDigest(file) {
    const hash = crypto.createHash("sha256");
    let length = 0;
    for await (const bytes of fs.createReadStream(file, { end: 128 * 1024 * 1024 })) {
        length += bytes.length;
        if (length > 128 * 1024 * 1024)
            throw failure("PROBE_RS_PACKAGE_INVALID", "Native helper exceeds its size limit");
        hash.update(bytes);
    }
    return hash.digest("hex");
}

class NativeFlashService {
    constructor({
        prepareConnection,
        getConfig,
        forgetFirmware,
        createProcess = (options) => new ProbeRsProcess(options)
    }) {
        this.prepareConnection = prepareConnection;
        this.getConfig = getConfig;
        this.forgetFirmware = forgetFirmware;
        this.createProcess = createProcess;
    }

    async withPlan({ cwd, elf, elfSha256, assertActive }, use) {
        const config = this.getConfig();
        const key = nativeFlashLimit(config.probeRsChip, config.probeRsTargetDescription, config.transport);
        if (config.backend !== "probe-rs" || key)
            throw failure("BACKEND_UNSUPPORTED", "Native Flash is unavailable for this configuration", key);
        const connection = await this.prepareConnection(cwd);
        connection.assertCurrent();
        assertActive?.();
        const chip = FLASH_CHIPS.get(connection.chip);
        if (!chip || connection.chip !== config.probeRsChip)
            throw failure("PROBE_CONFIGURATION_CHANGED", "The selected MCU changed during Flash preparation");
        const executableSha256 = await executableDigest(connection.nativeExecutable);
        const helper = this.createProcess({ cwd, nativeExecutable: connection.nativeExecutable });
        const { vendorId, productId, serial } = connection.selectionIdentity;
        try {
            connection.assertCurrent();
            assertActive?.();
            const plan = await helper
                .start(
                    {
                        chip,
                        elf,
                        elfSha256,
                        probe: {
                            vendorId,
                            productId,
                            serial,
                            speedKhz: connection.adapterSpeedKhz,
                            protocol: connection.transport
                        }
                    },
                    "flash.plan",
                    10000
                )
                .catch((error) => {
                    if (
                        error.code === "PROBE_RS_CONNECTION_FAILED" &&
                        error.message.includes("First request must initialize")
                    )
                        throw failure(
                            "PROBE_RS_FLASH_HELPER_OLD",
                            "Update the probe-rs helper to use Flash",
                            "backend.flashHelperOld"
                        );
                    if (error.code === "PROBE_RS_FLASH_RANGE") error.i18nKey = "backend.flashRange";
                    throw error;
                });
            if (
                plan?.chip !== chip ||
                !/^[a-z0-9_]+$/.test(plan.algorithm) ||
                !SHA256.test(plan.algorithmSha256) ||
                !Number.isInteger(plan.imageBytes) ||
                plan.imageBytes <= 0 ||
                plan.imageBytes > 1024 * 1024
            )
                throw failure("PROBE_RS_PROTOCOL_ERROR", "Invalid native Flash plan");
            const current = () => {
                connection.assertCurrent();
                assertActive?.();
            };
            current();
            const identity = {
                backend: "probe-rs",
                target: chip,
                probe: connection.probe,
                probeSerial: connection.probeSerial,
                selectionIdentity: connection.selectionIdentity,
                transport: connection.transport,
                adapterSpeedKhz: connection.adapterSpeedKhz,
                native: {
                    executableSha256,
                    algorithm: plan.algorithm,
                    algorithmSha256: plan.algorithmSha256
                }
            };
            let attaching = false;
            const attach = async () => {
                current();
                if (attaching) throw failure("PROBE_RS_FLASH_REPLAY", "Native Flash attachment was already requested");
                attaching = true;
                const link = await helper.request("flash.attach", null, 15000);
                if (
                    !/^[a-f0-9]{24}$/.test(link?.uid) ||
                    !Number.isInteger(link.speedKhz) ||
                    link.speedKhz <= 0 ||
                    link.speedKhz > 50000
                )
                    throw failure("PROBE_RS_PROTOCOL_ERROR", "Invalid native Flash attachment");
                current();
                let executed = false;
                return {
                    identity: {
                        ...identity,
                        native: { ...identity.native, targetUid: link.uid, speedKhz: link.speedKhz }
                    },
                    perform: (verify) => {
                        current();
                        if (executed) throw failure("PROBE_RS_FLASH_REPLAY", "Native Flash plan was already used");
                        executed = true;
                        return this.perform(helper, verify, plan.imageBytes, link.speedKhz);
                    }
                };
            };
            return await use(identity, attach);
        } finally {
            // Keep the caller's lease even on timeout until the OS confirms that the process released the probe.
            if (!(await helper.stop())) await helper.exitPromise;
        }
    }
    async perform(helper, verify, imageBytes, speedKhz) {
        try {
            const result = await helper.request(verify ? "flash.verify" : "flash.program", null, 120000);
            if (result?.verifiedBytes !== imageBytes || result.reset !== !verify)
                throw failure("PROBE_RS_PROTOCOL_ERROR", "Incomplete native Flash result");
            return { ...result, speedKhz };
        } catch (error) {
            if (verify || error.code === "PROBE_TARGET_MISMATCH") throw error;
            await Promise.resolve()
                .then(() => this.forgetFirmware?.())
                .catch(() => {});
            if (error.code === "PROBE_RS_FLASH_RESET_FAILED") {
                error.details = { ...error.details, verifiedBytes: imageBytes };
                error.i18nKey = "backend.flashResetFailed";
                throw error;
            }
            throw failure("PROBE_RS_FLASH_RESULT_UNKNOWN", error.message, "backend.flashUnknown", {
                ...error.details,
                resultUnknown: true
            });
        }
    }
}

module.exports = { NativeFlashService };
