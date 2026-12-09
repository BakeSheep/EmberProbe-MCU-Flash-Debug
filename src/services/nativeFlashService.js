"use strict";
const fs = require("fs");
const crypto = require("crypto");
const { ProbeRsProcess } = require("../probeRsProcess");
const { FLASH_LAYOUTS, normalizeNativeFlashChip } = require("../hardware/native-flash-options");
const { nativeFlashLimit } = require("./hardwareBackend");

const SHA256 = /^[a-f0-9]{64}$/;
const MAX_NATIVE_FLASH_BYTES = 64 * 1024 * 1024;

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
        createProcess = (options, handlers) => new ProbeRsProcess(options, handlers)
    }) {
        this.prepareConnection = prepareConnection;
        this.getConfig = getConfig;
        this.forgetFirmware = forgetFirmware;
        this.createProcess = createProcess;
    }

    async withPlan({ cwd, elf, elfSha256, assertActive, onProgress, signal }, use) {
        signal?.throwIfAborted();
        const config = this.getConfig();
        const key = nativeFlashLimit(config.probeRsChip, config.probeRsTargetDescription, config.transport);
        if (config.backend !== "probe-rs" || key)
            throw failure("BACKEND_UNSUPPORTED", "Native Flash is unavailable for this configuration", key);
        const connection = await this.prepareConnection(cwd);
        connection.assertCurrent();
        assertActive?.();
        const chip = normalizeNativeFlashChip(connection.chip, Boolean(connection.targetDescription));
        if (!chip || connection.chip !== config.probeRsChip)
            throw failure("PROBE_CONFIGURATION_CHANGED", "The selected MCU changed during Flash preparation");
        const layout = connection.targetDescription ? null : FLASH_LAYOUTS.get(chip);
        const executableSha256 = SHA256.test(connection.executableSha256)
            ? connection.executableSha256
            : await executableDigest(connection.nativeExecutable);
        const helper = this.createProcess(
            { cwd, nativeExecutable: connection.nativeExecutable },
            onProgress ? { onFlashProgress: onProgress } : {}
        );
        const { vendorId, productId, serial } = connection.selectionIdentity;
        const current = () => {
            signal?.throwIfAborted();
            connection.assertCurrent();
            assertActive?.();
        };
        const cancel = () => helper.abort(signal.reason);
        signal?.addEventListener("abort", cancel, { once: true });
        try {
            current();
            const plan = await helper.start(
                {
                    chip,
                    ...(connection.targetDescription ? { targetDescription: connection.targetDescription } : {}),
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
            );
            const maxBytes = layout ? layout.capacity : MAX_NATIVE_FLASH_BYTES;
            if (
                plan?.chip !== chip ||
                typeof plan.algorithm !== "string" ||
                !plan.algorithm ||
                plan.algorithm.length > 256 ||
                (layout && plan.algorithm !== layout.algorithm) ||
                !SHA256.test(plan.algorithmSha256) ||
                !Number.isInteger(plan.imageBytes) ||
                plan.imageBytes <= 0 ||
                plan.imageBytes > maxBytes
            )
                throw failure("PROBE_RS_PROTOCOL_ERROR", "Invalid native Flash plan");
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
                    algorithmSha256: plan.algorithmSha256,
                    ...(connection.targetDescription ? { targetDescription: connection.targetDescription } : {})
                }
            };
            let attaching = false;
            const attach = async () => {
                current();
                if (attaching) throw failure("PROBE_RS_FLASH_REPLAY", "Native Flash attachment was already requested");
                attaching = true;
                const link = await helper.request("flash.attach", null, 15000);
                const validUid = link?.uid == null || /^[a-f0-9]{24}$/.test(link.uid);
                if (!validUid || !Number.isInteger(link?.speedKhz) || link.speedKhz <= 0 || link.speedKhz > 50000)
                    throw failure("PROBE_RS_PROTOCOL_ERROR", "Invalid native Flash attachment");
                current();
                let executed = false;
                return {
                    identity: {
                        ...identity,
                        native: {
                            ...identity.native,
                            ...(link.uid ? { targetUid: link.uid } : {}),
                            speedKhz: link.speedKhz
                        }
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
            signal?.removeEventListener("abort", cancel);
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
