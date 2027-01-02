"use strict";
const { requireAgentAccess } = require("./services/agentAuthorizationPolicy");

const crypto = require("crypto");
const { ConfirmationStore } = require("./confirmationStore");
const { normalizeFileIdentity } = require("./fileIdentity");
const { normalizeTransport } = require("./openocdScripts");
const {
    connectionError,
    normalizeProbeSerial,
    normalizeAdapterSpeed,
    normalizeOpenOcdFlashPreset,
    probeFamily,
    assertWriteIdentity,
    canRememberWrite,
    canExecuteOnVerifiedConnection
} = require("./hardware/probeConnection");

const DEFAULT_TTL_MS = 5 * 60 * 1000;
// Workspace authorization for programming binds the ELF path and connection, not the ELF contents, so rebuilt firmware
// can be programmed again; every result still reports the actual SHA-256. Only flash.execute qualifies; verification
// (flash.verify) is confirmed per call unless the user enabled the separate full-access workspace grant.
const DEFAULT_TRUST_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_STORAGE_KEY = "agent.flashTrusted";

const FLASH_TRUST_SCHEMA = 2;
// Preserve the two established USB confirmation shapes. Unrecognized owners always
// require independent device or endpoint evidence, even when the adapter claims USB.
const USB_CONFIRMATION_FORMATS = new Map([
    ["openocd", { omitPublicOwner: true }],
    ["probe-rs", { requiresAttachment: true }]
]);

// Unrouted legacy USB callers have always used OpenOCD. Routed operations always supply the owner.
function flashBackendId(plan, owner) {
    const ids = [owner, plan?.backendId, plan?.backend].filter((value) => value !== undefined && value !== "");
    if (ids.some((id) => typeof id !== "string" || !id.trim() || id.trim() !== ids[0]))
        throw invalid("Flash identity does not belong to the selected backend");
    return ids[0] || "openocd";
}

function bindFlashPlan(identity, owner, elf, operation) {
    if (!owner) throw invalid("Missing Flash operation owner");
    return { ...identity, backendId: flashBackendId(identity, owner), elf, operation };
}

function isLoopbackEndpoint(value) {
    const text = String(value || "")
        .trim()
        .replace(/^tcp:\/\//i, "")
        .replace(/^tcp:/i, "");
    if (!text) return false;
    const match = /^(?:\[([^\]]+)\]|([^:]+))(?::\d{1,5})?$/.exec(text);
    const host = (match?.[1] || match?.[2] || "").toLowerCase();
    return /^(?:127\.|::ffff:127\.)/.test(host) || host === "localhost" || host === "::1" || text === "::1";
}

function isCustomOrBridgedPlan(plan) {
    const backend = flashBackendId(plan);
    return (
        !USB_CONFIRMATION_FORMATS.get(backend) ||
        plan?.bridged === true ||
        plan?.endpointEphemeral === true ||
        plan?.selectionIdentity?.ephemeral === true
    );
}

function stableIdentitySummary(plan = {}) {
    const selection = plan?.selectionIdentity || {};
    const serial = String(plan?.probeSerial || selection.serial || "").trim();
    const deviceId = String(plan?.deviceId || selection.deviceId || "").trim();
    const remoteIdentity = String(
        plan?.remoteIdentity || plan?.logicalEndpoint || selection.remoteIdentity || selection.logicalEndpoint || ""
    ).trim();
    const endpoint = String(plan?.endpoint || selection.endpoint || "").trim();
    const ephemeral =
        plan?.endpointEphemeral === true ||
        selection.ephemeral === true ||
        (plan?.bridged === true && isLoopbackEndpoint(endpoint));
    const distinguishableEndpoint = endpoint && !ephemeral ? endpoint : "";
    const verifiedDevice = Boolean(serial || deviceId || remoteIdentity);
    const anonymous =
        plan?.anonymous === true || selection.anonymous === true || (isCustomOrBridgedPlan(plan) && !verifiedDevice);
    return {
        serial,
        deviceId,
        remoteIdentity,
        endpoint,
        ephemeral,
        distinguishableEndpoint,
        verifiedDevice,
        anonymous
    };
}

// Compare independent observations. A missing device field cannot be filled in from the plan.
function assertObservedFlashIdentity(plan, observed) {
    const expected = stableIdentitySummary(plan);
    const actual = stableIdentitySummary({ ...observed, bridged: true });
    const keys = ["deviceId", "serial", "remoteIdentity", "distinguishableEndpoint"];
    for (const key of keys) {
        if (expected[key] && !actual[key])
            throw connectionError("PROBE_IDENTITY_UNVERIFIED", "Missing bridge identity evidence");
        if (expected[key] && actual[key] !== expected[key]) throw invalid("Bridge target changed after confirmation");
    }
    if (
        (!expected.verifiedDevice && !expected.distinguishableEndpoint) ||
        (observed?.anonymous === true && !expected.anonymous) ||
        (observed?.target && observed.target !== plan.target)
    )
        throw invalid("Unverified or changed bridge target");
}

function flashIdentity(plan) {
    assertWriteIdentity(plan);
    const operation = plan?.operation || "flash.execute";
    if (!["flash.execute", "flash.verify"].includes(operation)) throw invalid("Invalid Flash operation");
    const customOrBridged = isCustomOrBridgedPlan(plan);
    const summary = stableIdentitySummary(plan);
    if (customOrBridged && !summary.verifiedDevice && !summary.distinguishableEndpoint) {
        throw connectionError(
            "PROBE_IDENTITY_UNVERIFIED",
            "Cannot verify the target hardware identity before flashing; bind a verified device or distinguishable endpoint"
        );
    }
    const backend = flashBackendId(plan);
    const transportKind = String(plan?.transportKind || "").trim();
    return {
        backendId: backend,
        operation,
        elf: {
            path: normalizeFileIdentity(plan?.elf?.path || ""),
            sha256: String(plan?.elf?.sha256 || "")
        },
        transport: normalizeTransport(plan?.transport),
        probeSerial: normalizeProbeSerial(plan?.probeSerial || summary.serial, probeFamily(plan || {})),
        ...(plan?.selectionIdentity ? { selectionIdentity: plan.selectionIdentity } : {}),
        adapterSpeedKhz: normalizeAdapterSpeed(plan?.adapterSpeedKhz),
        target: String(plan?.target || ""),
        probe: String(plan?.probe || ""),
        openocd: String(plan?.openocd || ""),
        ...(plan?.openocdFlashPreset
            ? { openocdFlashPreset: normalizeOpenOcdFlashPreset(plan.openocdFlashPreset) }
            : {}),
        ...(!USB_CONFIRMATION_FORMATS.get(backend)?.omitPublicOwner ? { backend } : {}),
        ...(USB_CONFIRMATION_FORMATS.get(backend)?.requiresAttachment ? { native: plan.native } : {}),
        ...(transportKind ? { transportKind } : {}),
        ...(summary.distinguishableEndpoint ? { endpoint: summary.distinguishableEndpoint } : {}),
        ...(summary.deviceId ? { deviceId: summary.deviceId } : {}),
        ...(summary.remoteIdentity ? { remoteIdentity: summary.remoteIdentity } : {}),
        ...(customOrBridged ? { anonymous: summary.anonymous } : {}),
        ...(plan?.settingsFingerprint !== undefined ? { settingsFingerprint: plan.settingsFingerprint } : {})
    };
}

// The remembered identity is the confirmation identity without the image digest.
function flashTrustIdentity(plan) {
    const { elf, ...identity } = flashIdentity(plan);
    return { ...identity, elfPath: elf.path };
}

function fingerprint(plan) {
    return crypto
        .createHash("sha256")
        .update(JSON.stringify(flashIdentity(plan)))
        .digest("hex");
}

function trustFingerprint(plan) {
    return crypto
        .createHash("sha256")
        .update(JSON.stringify(flashTrustIdentity(plan)))
        .digest("hex");
}

function attachmentFingerprint(plan, digest = fingerprint) {
    if (!USB_CONFIRMATION_FORMATS.get(flashBackendId(plan))?.requiresAttachment) return digest(plan);
    const { targetUid: _targetUid, speedKhz: _speedKhz, ...native } = plan.native;
    return digest({ ...plan, native });
}

function invalid(message) {
    return Object.assign(new Error(message), {
        code: "FLASH_CONFIRMATION_INVALID",
        category: "user_decision",
        retryable: false
    });
}

function flashQuestion(identity, rememberable) {
    if (USB_CONFIRMATION_FORMATS.get(identity.backendId)?.requiresAttachment) {
        const action =
            identity.operation === "flash.verify"
                ? "Attach the selected USB probe and verify Flash once?"
                : rememberable
                  ? "Attach the selected USB probe and erase and program Flash once, or remember this ELF path and the attached MCU for 24 hours?"
                  : "Attach the selected USB probe and erase and program Flash once?";
        return action + " Attaching can clear hardware breakpoints and change MCU debug settings.";
    }
    if (identity.operation === "flash.verify")
        return "Allow this one-time Flash verification? It temporarily halts the target and restores its prior state.";
    if (!rememberable) return "Allow this one-time MCU flash erase and firmware download?";
    return "Allow this MCU flash erase and firmware download once, or allow programming this ELF path through this probe, target and OpenOCD in this workspace for 24 hours? Rebuilding the same ELF path keeps the permission; changing the path, target, probe or OpenOCD requires confirmation again.";
}

class FlashAuthorization {
    constructor(options = {}) {
        const { attachAuthorizationPolicy } = require("./services/agentAuthorizationPolicy");
        this.storage = options.storage || null;
        this.policy = attachAuthorizationPolicy(this, options);
        this.storageKey = options.storageKey || DEFAULT_STORAGE_KEY;
        this.ttlMs = options.ttlMs || DEFAULT_TTL_MS;
        this.trustTtlMs = options.trustTtlMs || DEFAULT_TRUST_TTL_MS;
        this.now = options.now || (() => Date.now());
        this.createId = options.createId || (() => crypto.randomBytes(16).toString("hex"));
        this.confirmations = new ConfirmationStore({ ttlMs: this.ttlMs, now: this.now, createId: this.createId });
        this.pending = this.confirmations.pending;
        this._writes = Promise.resolve();
        const previous = this.storage?.get(this.storageKey, null);
        if (previous && previous.schemaVersion !== FLASH_TRUST_SCHEMA) {
            // A legacy digest has no reliable owner. Do not migrate it into a new grant.
            this._writes = Promise.resolve()
                .then(async () => {
                    const current = this.storage.get(this.storageKey, null);
                    if (current && current.schemaVersion !== FLASH_TRUST_SCHEMA)
                        await this.storage.update(this.storageKey, undefined);
                })
                .catch(() => {});
        }
    }

    _prune() {
        this.confirmations.prune();
    }

    canRemember(plan) {
        if (!this.storage || (plan?.operation || "flash.execute") !== "flash.execute") return false;
        if (!canRememberWrite(plan)) return false;
        const summary = stableIdentitySummary(plan);
        if (summary.anonymous) return false;
        if (isCustomOrBridgedPlan(plan) && !summary.verifiedDevice) return false;
        return true;
    }

    _connectionVerified(plan) {
        const summary = stableIdentitySummary(plan);
        if (isCustomOrBridgedPlan(plan)) {
            return !summary.anonymous && summary.verifiedDevice;
        }
        return canExecuteOnVerifiedConnection(plan);
    }

    isFullyAllowed(plan) {
        return (
            this.policy.evaluate({
                requiresConnection: true,
                verifiedConnection: this._connectionVerified(plan)
            }).mode === "full"
        );
    }

    _saved() {
        const saved = this.storage?.get(this.storageKey, null);
        return saved?.schemaVersion === FLASH_TRUST_SCHEMA &&
            typeof saved.backendId === "string" &&
            Number.isFinite(saved.trustedAt)
            ? saved
            : null;
    }

    isTrusted(plan) {
        if (!this.canRemember(plan)) return false;
        const saved = this._saved();
        const age = this.now() - (saved?.trustedAt ?? NaN);
        if (!saved || age < 0 || age >= this.trustTtlMs) return false;
        const owner = flashBackendId(plan);
        if (saved.backendId !== owner) return false;
        const key =
            USB_CONFIRMATION_FORMATS.get(owner)?.requiresAttachment && !plan.native?.speedKhz
                ? "attachmentIdentity"
                : "identity";
        return saved[key] === trustFingerprint(plan);
    }

    status(plan = null) {
        const saved = this._saved();
        const trusted = !!plan && this.isTrusted(plan);
        return {
            scope: "workspace",
            trusted,
            saved: !!saved,
            ...(saved
                ? {
                      target: saved.target || null,
                      expiresAt: new Date(saved.trustedAt + this.trustTtlMs).toISOString(),
                      expired: this.now() - saved.trustedAt >= this.trustTtlMs
                  }
                : {})
        };
    }

    authorize(plan, confirmationId, options = {}) {
        this._prune();
        const id = String(confirmationId || "").trim();
        const remember = !!options.remember;
        if (id) requireAgentAccess(this.policy);
        if (remember && !this.canRemember(plan))
            throw invalid("This Flash operation or probe supports one-time permission only");
        if (!id) {
            if (remember) throw invalid("--remember requires a valid confirmation ID");
            const canonical = flashIdentity(plan);
            const { backendId: _owner, ...identity } = canonical;
            const verdict = requireAgentAccess(this.policy, {
                requiresConnection: true,
                verifiedConnection: this._connectionVerified(plan),
                hasRememberedGrant: this.isTrusted(plan)
            });
            if (verdict.decision === "allow") {
                return {
                    authorized: true,
                    confirmationRequired: false,
                    mode: verdict.mode,
                    ...(verdict.mode === "workspace" ? { trustedExpiresAt: this.status(plan).expiresAt } : {}),
                    ...identity
                };
            }
            const { confirmationId: nextId, expiresAt } = this.confirmations.request(canonical);
            const rememberable = this.canRemember(plan);
            return {
                authorized: false,
                confirmationRequired: true,
                confirmationId: nextId,
                expiresAt,
                choices: rememberable ? ["once", "workspace", "deny"] : ["once", "deny"],
                question: flashQuestion(canonical, rememberable),
                ...identity
            };
        }
        const pending = this.pending.get(id);
        this.pending.delete(id);
        if (!pending || pending.expiresAt <= this.now()) throw invalid("Flash confirmation is invalid or expired");
        if (pending.fingerprint !== fingerprint(plan)) {
            throw invalid("The ELF or hardware connection changed after confirmation was requested");
        }
        const { backendId: _owner, ...identity } = flashIdentity(plan);
        return { authorized: true, mode: remember ? "workspace" : "once", remember, ...identity };
    }

    _serialize(write) {
        const next = this._writes.then(write);
        this._writes = next.catch(() => {});
        return next;
    }

    async remember(plan, assertCurrent = () => {}) {
        if (!this.canRemember(plan)) throw invalid("This Flash operation or probe supports one-time permission only");
        const identity = flashTrustIdentity(plan);
        const native = USB_CONFIRMATION_FORMATS.get(identity.backendId)?.requiresAttachment;
        if (native && !plan.native?.speedKhz) throw invalid("Native Flash permission requires a verified link");
        const entry = {
            schemaVersion: FLASH_TRUST_SCHEMA,
            backendId: identity.backendId,
            trustedAt: this.now(),
            identity: trustFingerprint(plan),
            ...(native ? { attachmentIdentity: attachmentFingerprint(plan, trustFingerprint) } : {}),
            target: { elfPath: identity.elfPath, target: identity.target, probe: identity.probe }
        };
        return this._serialize(async () => {
            assertCurrent();
            await this.storage.update(this.storageKey, entry);
            try {
                assertCurrent();
            } catch (error) {
                const stored = this._saved();
                if (stored?.identity === entry.identity && stored.trustedAt === entry.trustedAt)
                    await this.storage.update(this.storageKey, undefined);
                throw error;
            }
            return this.status(plan);
        });
    }

    async revokeTrust(plan) {
        await this._serialize(async () => {
            if (this.isTrusted(plan)) await this.storage.update(this.storageKey, undefined);
        });
    }

    async reset() {
        this.pending.clear();
        if (this.storage) await this._serialize(() => this.storage.update(this.storageKey, undefined));
        return { scope: "workspace", trusted: false, saved: false };
    }
}

module.exports = {
    FlashAuthorization,
    bindFlashPlan,
    attachmentFingerprint,
    assertObservedFlashIdentity,
    flashIdentity,
    flashTrustIdentity,
    fingerprint,
    trustFingerprint,
    DEFAULT_TTL_MS,
    DEFAULT_TRUST_TTL_MS,
    DEFAULT_STORAGE_KEY
};
