"use strict";
const fs = require("fs");
const crypto = require("crypto");
const { ProbeRsProcess } = require("../probeRsProcess");
const {
    FLASH_LAYOUTS,
    normalizeNativeFlashChip,
    nativeFlashOptionsMatch,
    nativeFlashSpeed
} = require("../hardware/native-flash-options");
const { normalizeProbeSerial, normalizeAdapterSpeed } = require("../hardware/probeConnection");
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

    async withPlan({ cwd, elf, elfSha256, expectedImageBytes = undefined, assertActive, onProgress, signal }, use) {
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
                plan.imageBytes > maxBytes ||
                (Number.isInteger(expectedImageBytes) && plan.imageBytes !== expectedImageBytes)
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

    supportsAgentConfig(configured) {
        return configured?.backend === "probe-rs";
    }

    supportsDownload(request) {
        return request?.backend === "probe-rs";
    }

    createAgentFlashFacet() {
        return createProbeRsAgentFlashHandlers(this);
    }
}

function withValidatedNativePlan(nativeFlash, request, elf, snapshot, use, ctx) {
    const assertActive = () => {
        ctx.assertFlashAvailable?.();
        ctx.assertActive?.();
    };
    return nativeFlash.withPlan(
        { cwd: ctx.cwd(), elf: snapshot, elfSha256: elf.sha256, assertActive },
        (identity, attach) => {
            const currentConfig = ctx.getConfig();
            const expectedSpeed = request.explicitAdapterSpeedKhz
                ? request.adapterSpeedKhz
                : nativeFlashSpeed(currentConfig, identity.selectionIdentity?.family);
            if (
                request.target !== identity.target ||
                request.probe !== identity.probe ||
                (request.configuredAdapterSpeedKhz !== undefined &&
                    normalizeAdapterSpeed(currentConfig.adapterSpeedKhz) !== request.configuredAdapterSpeedKhz) ||
                expectedSpeed !== identity.adapterSpeedKhz
            ) {
                throw Object.assign(new Error("Native Flash settings changed during preparation"), {
                    code: "PROBE_CONFIGURATION_CHANGED",
                    retryable: false
                });
            }
            const family = identity.selectionIdentity.family;
            if (
                request.probeSerial &&
                normalizeProbeSerial(request.probeSerial, family) !== normalizeProbeSerial(identity.probeSerial, family)
            ) {
                throw Object.assign(new Error("The USB probe does not match the workspace selection"), {
                    code: "PROBE_IDENTITY_UNVERIFIED",
                    retryable: false
                });
            }
            return use(identity, attach);
        }
    );
}

function createProbeRsAgentFlashHandlers(defaultNativeFlash = null) {
    return {
        supportsAgentFlash: true,
        agentIdentityRequiresLease: false,
        agentLeaseMode: "on-attach",
        async prepareAgentRequest(params, { configured, getSelectedProbe, assertFlashAvailable }) {
            assertFlashAvailable?.();
            const target = normalizeNativeFlashChip(
                configured.probeRsChip,
                Boolean(configured.probeRsTargetDescription)
            );
            const family = configured.selectedProbe?.family || getSelectedProbe?.()?.family;
            const configuredSpeed = normalizeAdapterSpeed(configured.adapterSpeedKhz);
            if (!nativeFlashOptionsMatch(configured, params, family)) {
                throw Object.assign(new Error("Native Flash must use the workspace MCU, USB probe and SWD settings"), {
                    code: "PROBE_CONFIGURATION_CHANGED",
                    retryable: false
                });
            }
            return {
                backend: "probe-rs",
                target,
                probe: configured.debugger,
                probeSerial: params.probeSerial,
                transport: "swd",
                adapterSpeedKhz: nativeFlashSpeed(configured, family),
                configuredAdapterSpeedKhz: configuredSpeed,
                explicitAdapterSpeedKhz: Boolean(params.adapterSpeedKhz || configuredSpeed)
            };
        },
        async prepareAgentIdentity(request, ctx) {
            const nativeFlash = ctx.nativeFlash || defaultNativeFlash;
            return withValidatedNativePlan(nativeFlash, request, ctx.elf, ctx.elf.path, (identity) => identity, {
                cwd: ctx.cwd,
                getConfig: ctx.getConfig,
                assertFlashAvailable: ctx.assertFlashAvailable,
                assertActive: ctx.assertCurrent
            });
        },
        withAgentAttachment(ctx, use) {
            return withValidatedNativePlan(
                ctx.nativeFlash || defaultNativeFlash,
                ctx.request,
                ctx.inspected,
                ctx.snapshot,
                use,
                {
                    cwd: ctx.cwd,
                    getConfig: ctx.getConfig,
                    assertFlashAvailable: ctx.assertFlashAvailable,
                    assertActive: ctx.assertCurrent
                }
            );
        },
        async executeAgentFlash({ attached, verify, assertCurrent }) {
            assertCurrent();
            try {
                const result = await attached.perform(verify);
                return {
                    backend: "probe-rs",
                    verified: true,
                    verifiedBytes: result.verifiedBytes,
                    imageResults: result.imageResults,
                    ...(verify
                        ? {}
                        : { programming: { unchanged: false, flashClockKhz: result.speedKhz, speedFallback: false } }),
                    recordConnection: null
                };
            } catch (error) {
                if (!verify || error.code !== "PROBE_RS_FLASH_VERIFY_FAILED") throw error;
                return {
                    backend: "probe-rs",
                    verified: false,
                    detail: error.message,
                    recordConnection: null,
                    diagnostic: { code: error.code, message: error.message, retryable: false, details: error.details }
                };
            }
        }
    };
}

module.exports = { NativeFlashService, createProbeRsAgentFlashHandlers };
