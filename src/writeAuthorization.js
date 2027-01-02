"use strict";
const { requireAgentAccess } = require("./services/agentAuthorizationPolicy");
const crypto = require("crypto");
const { ConfirmationStore } = require("./confirmationStore");
const {
    resolvedConnectionIdentity,
    assertWriteIdentity,
    canRememberWrite,
    canExecuteOnVerifiedConnection
} = require("./hardware/probeConnection");
const { normalizeTargetSelection } = require("./hardware/openocdLaunch");
const { normalizeConnectionIdentity, hasConnectionTarget } = require("./backends/contract");
const { normalizeTargetIdentity } = require("./chip/targetIdentity");

function writeConnectionIdentity(connection) {
    if (!connection) return null;
    assertWriteIdentity(connection);
    if (
        connection.backendId === "probe-rs" ||
        connection.samplingBackend === "probe-rs" ||
        connection.kind === "probe-rs"
    ) {
        const native = connection.native;
        const vid = Number.isInteger(native?.vendorId) ? native.vendorId.toString(16).padStart(4, "0") : "";
        const pid = Number.isInteger(native?.productId) ? native.productId.toString(16).padStart(4, "0") : "";
        const probe = native && vid && pid ? `${vid}:${pid}:${native.serial}` : connection.probe;
        const target = native?.chip || connection.target;
        const transport = native?.protocol || connection.transport;
        const targetDescription = native?.targetDescription || connection.targetDescription;
        const speedKhz = native?.speedKhz ?? connection.speedKhz;
        const sessionId = connection.nativeConnectionId || connection.sessionId;
        return {
            kind: "probe-rs",
            probe: probe ? String(probe) : "",
            target: target ? String(target) : "",
            ...(transport ? { transport: String(transport) } : {}),
            ...(targetDescription ? { targetDescription: String(targetDescription) } : {}),
            ...(Number.isInteger(speedKhz) && speedKhz > 0 ? { speedKhz } : {}),
            ...(sessionId ? { sessionId: String(sessionId) } : {})
        };
    }
    if (connection.backendId && connection.backendId !== "openocd" && connection.backendId !== "xrdap") {
        const identity = normalizeConnectionIdentity(connection);
        assertWriteIdentity(identity);
        return identity;
    }
    if (connection.kind === "dap") {
        return {
            kind: "dap",
            sessionId: String(connection.sessionId || ""),
            workspace: String(connection.workspace || ""),
            ...(connection.selectionIdentity ? { selectionIdentity: connection.selectionIdentity } : {}),
            ...(connection.stopEpoch === undefined ? {} : { stopEpoch: connection.stopEpoch })
        };
    }
    const effective =
        connection.mode !== "debug" && connection.samplingAdapterSpeedKhz
            ? { ...connection, adapterSpeedKhz: connection.samplingAdapterSpeedKhz }
            : connection;
    // A saved confirmation can be normalized again after the native session options are gone.
    const memoryAp = connection.backend === "xrdap" ? connection.xrdapMemoryAp : connection.memoryAp;
    const targetIdentity = normalizeTargetIdentity(connection.targetIdentity);
    return {
        kind: "openocd",
        ...resolvedConnectionIdentity(effective),
        ...normalizeTargetSelection(connection),
        ...(memoryAp === undefined ? {} : { memoryAp }),
        ...(targetIdentity ? { targetIdentity } : {})
    };
}

function connectionFingerprint(plan) {
    /** @type {any} */
    const identity = writeConnectionIdentity(plan?.connection);
    if (!identity) return "";
    if ("backendId" in identity) {
        if (!hasConnectionTarget(identity)) return "";
    } else if (identity.kind === "dap") {
        if (!identity.sessionId) return "";
    } else if (!identity.probe || !identity.target) return "";
    return JSON.stringify(identity);
}

// Workspace 24h trust binds to the stable physical probe/target/configuration identity rather than
// ephemeral per-session UUIDs (such as probe-rs nativeConnectionId), so trust survives sampling restarts.
function trustConnectionFingerprint(plan) {
    /** @type {any} */
    const identity = writeConnectionIdentity(plan?.connection);
    if (!identity) return "";
    if ("backendId" in identity) {
        if (!hasConnectionTarget(identity)) return "";
        return JSON.stringify(identity);
    }
    if (identity.kind === "dap") return identity.sessionId ? JSON.stringify(identity) : "";
    if (!identity.probe || !identity.target) return "";
    if (identity.kind === "probe-rs") {
        const { sessionId: _sessionId, ...stable } = identity;
        return JSON.stringify(stable);
    }
    return JSON.stringify(identity);
}

const DEFAULT_STORAGE_KEY = "agent.writeTrusted";
const DEFAULT_TTL_MS = 5 * 60 * 1000;
// Workspace trust expiry: a permanent grant would let any process holding the Bridge token write RAM silently without
// the user noticing, so it lasts 24 hours and then the two-stage confirmation is required again
const DEFAULT_TRUST_TTL_MS = 24 * 60 * 60 * 1000;

function writePlanIdentity(plan) {
    const elf = plan?.elfResult?.elf || {};
    return {
        elf: { path: String(elf.path || ""), sha256: String(elf.sha256 || "") },
        connection: writeConnectionIdentity(plan?.connection),
        ...(plan?.runtimeChecks ? { runtimeChecks: plan.runtimeChecks } : {}),
        ...(plan?.runtimeContext ? { runtimeContext: plan.runtimeContext } : {}),
        items: (plan?.items || []).map((item) => ({
            name: item.name,
            address: Number(item.address) >>> 0,
            type: item.type,
            bytes: Array.from(item.bytes || [])
        }))
    };
}

function fingerprintWritePlan(plan) {
    return crypto
        .createHash("sha256")
        .update(JSON.stringify(writePlanIdentity(plan)))
        .digest("hex");
}

function authorizationError(message, code, details) {
    return Object.assign(new Error(message), { code, retryable: false, ...(details ? { details } : {}) });
}

class WriteAuthorization {
    constructor(storage, options = {}) {
        const { attachAuthorizationPolicy } = require("./services/agentAuthorizationPolicy");
        this.storage = storage;
        this.policy = attachAuthorizationPolicy(this, options);
        this.storageKey = options.storageKey || DEFAULT_STORAGE_KEY;
        this.ttlMs = options.ttlMs || DEFAULT_TTL_MS;
        this.trustTtlMs = options.trustTtlMs || DEFAULT_TRUST_TTL_MS;
        this.now = options.now || (() => Date.now());
        this.createId = options.createId || (() => crypto.randomBytes(16).toString("hex"));
        this.confirmations = new ConfirmationStore({ now: this.now, ttlMs: this.ttlMs, createId: this.createId });
        this.pending = this.confirmations.pending;
    }

    isTrusted(plan = null) {
        const trust = this.storage.get(this.storageKey, null);
        const sha256 = plan?.elfResult?.elf?.sha256;
        const age = this.now() - trust?.trustedAt;
        // Legacy timestamps/booleans and missing fingerprints fail closed.
        return !!(
            canRememberWrite(writeConnectionIdentity(plan?.connection)) &&
            trust &&
            typeof trust === "object" &&
            Number.isFinite(trust.trustedAt) &&
            age >= 0 &&
            age < this.trustTtlMs &&
            typeof sha256 === "string" &&
            sha256 &&
            trust.elfSha256 === sha256 &&
            trustConnectionFingerprint(plan) &&
            trust.connection === trustConnectionFingerprint(plan)
        );
    }

    status(plan = null) {
        return this.isTrusted(plan)
            ? {
                  trusted: true,
                  scope: "workspace",
                  elfSha256: this.storage.get(this.storageKey).elfSha256,
                  trustedExpiresAt: new Date(
                      this.storage.get(this.storageKey).trustedAt + this.trustTtlMs
                  ).toISOString()
              }
            : { trusted: false, scope: "workspace" };
    }

    _prune() {
        this.confirmations.prune();
    }

    _request(plan) {
        this._prune();
        const identity = writePlanIdentity(plan);
        const { confirmationId, expiresAt } = this.confirmations.request(identity);
        return {
            authorized: false,
            response: {
                confirmationRequired: true,
                confirmationId,
                expiresAt,
                scope: "workspace",
                question: !canRememberWrite(identity.connection)
                    ? `This probe has no reliable serial number. Allow this one-time MCU memory write?${plan.haltRequired ? " (Target will briefly halt during non-32-bit/unaligned write.)" : ""}`
                    : `Allow this MCU memory write?${plan.haltRequired ? " (Target will briefly halt during non-32-bit/unaligned write.)" : ""} Choose once, or allow future writes for this ELF and connection in this workspace for 24 hours. Changing the ELF or connection requires confirmation again.`,
                ...(plan.haltRequired ? { haltRequired: true } : {}),
                choices: canRememberWrite(identity.connection) ? ["once", "workspace"] : ["once"],
                elf: identity.elf,
                connection: identity.connection,
                items: (plan.items || []).map((item) => ({
                    name: item.name,
                    address: `0x${(Number(item.address) >>> 0).toString(16).toUpperCase()}`,
                    type: item.type,
                    value: item.value
                }))
            }
        };
    }

    authorize(plan, options = {}) {
        const identity = writeConnectionIdentity(plan?.connection);
        const canRemember = canRememberWrite(identity);
        const canExecute = canExecuteOnVerifiedConnection(identity);
        if (options.remember && !canRemember)
            throw authorizationError(
                "This probe supports one-time write permission only",
                "WRITE_CONFIRMATION_INVALID"
            );
        if (!connectionFingerprint(plan))
            throw authorizationError(
                "A connection identity is required before confirming a write",
                "WRITE_CONNECTION_REQUIRED"
            );
        if (options.confirmationId || options.remember || options.allowTrusted === false)
            requireAgentAccess(this.policy);
        else {
            const verdict = requireAgentAccess(this.policy, {
                requiresConnection: true,
                verifiedConnection: canExecute,
                hasRememberedGrant: this.isTrusted(plan)
            });
            if (verdict.decision === "allow") return { authorized: true, mode: verdict.mode, remember: false };
        }
        const confirmationId = String(options.confirmationId || "").trim();
        if (!confirmationId) {
            if (options.remember)
                throw authorizationError("--remember requires a valid confirmation ID", "WRITE_CONFIRMATION_INVALID");
            return this._request(plan);
        }

        this._prune();
        const pending = this.pending.get(confirmationId);
        this.pending.delete(confirmationId);
        if (!pending || pending.expiresAt <= this.now()) {
            throw authorizationError(
                "Write confirmation is invalid or expired; request confirmation again",
                "WRITE_CONFIRMATION_INVALID"
            );
        }

        const currentIdentity = writePlanIdentity(plan);
        if (
            currentIdentity.elf.path !== pending.identity.elf.path ||
            currentIdentity.elf.sha256 !== pending.identity.elf.sha256
        ) {
            throw authorizationError(
                "The configured ELF changed after write confirmation was requested; review the new addresses and confirm again",
                "ELF_CHANGED_DURING_WRITE_CONFIRMATION",
                { previous: pending.identity.elf, current: currentIdentity.elf }
            );
        }
        if (fingerprintWritePlan(plan) !== pending.fingerprint) {
            throw authorizationError(
                "The connection, requested variables or values changed; request confirmation again",
                "WRITE_CONFIRMATION_INVALID"
            );
        }
        return { authorized: true, mode: options.remember ? "workspace" : "once", remember: !!options.remember };
    }

    async trustWorkspace(plan) {
        if (!canRememberWrite(writeConnectionIdentity(plan?.connection)))
            throw authorizationError(
                "This probe supports one-time write permission only",
                "WRITE_CONFIRMATION_INVALID"
            );
        const elfSha256 = plan?.elfResult?.elf?.sha256;
        const trustConnection = trustConnectionFingerprint(plan);
        if (typeof elfSha256 !== "string" || !elfSha256 || !trustConnection) {
            throw authorizationError(
                "ELF fingerprint and connection identity are required to remember write permission",
                "WRITE_CONFIRMATION_INVALID"
            );
        }
        await this.storage.update(this.storageKey, {
            trustedAt: this.now(),
            elfSha256,
            connection: trustConnection
        });
        return this.status(plan);
    }

    async reset() {
        this.pending.clear();
        await this.storage.update(this.storageKey, false);
        return this.status();
    }
}

module.exports = {
    WriteAuthorization,
    writePlanIdentity,
    fingerprintWritePlan,
    writeConnectionIdentity,
    DEFAULT_STORAGE_KEY,
    DEFAULT_TTL_MS,
    DEFAULT_TRUST_TTL_MS
};
