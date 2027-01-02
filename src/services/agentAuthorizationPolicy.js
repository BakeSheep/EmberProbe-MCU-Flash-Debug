"use strict";
const { canRememberWrite, canExecuteOnVerifiedConnection } = require("../hardware/probeConnection");

/**
 * Single host authorization decision entry for Agent / MCP operations.
 * Workspace trust, Agent access, and the sidebar "fullAccess" toggle are authoritative;
 * MCP arguments can never escalate privileges.
 *
 * @param {{
 *   trusted: boolean,
 *   agentEnabled: boolean,
 *   fullAccess?: boolean,
 *   hasRememberedGrant?: boolean,
 *   confirmedOnce?: boolean,
 *   requiresConnection?: boolean,
 *   verifiedConnection?: boolean
 * }} input
 * @returns {{ decision: "allow" | "confirm" | "deny", mode: "full" | "workspace" | "once" | "confirm" | "deny", reason: string }}
 */
function evaluateAgentAuthorization(input) {
    if (!input || input.trusted !== true) {
        return { decision: "deny", mode: "deny", reason: "workspace_untrusted" };
    }
    if (input.agentEnabled !== true) {
        return { decision: "deny", mode: "deny", reason: "agent_disabled" };
    }
    if (input.confirmedOnce === true) {
        return { decision: "allow", mode: "once", reason: "confirmed" };
    }
    if (input.fullAccess === true) {
        if (input.requiresConnection === true && input.verifiedConnection !== true) {
            return { decision: "confirm", mode: "confirm", reason: "connection_unverified" };
        }
        return { decision: "allow", mode: "full", reason: "full_access" };
    }
    if (input.hasRememberedGrant === true) {
        return { decision: "allow", mode: "workspace", reason: "remembered" };
    }
    return { decision: "confirm", mode: "confirm", reason: "confirmation_required" };
}

class AgentAuthorizationPolicy {
    /**
     * @param {{
     *   isTrusted?: () => boolean,
     *   isAgentEnabled?: () => boolean,
     *   isFullAccess?: () => boolean
     * }} [options]
     */
    constructor(options = {}) {
        this._isTrusted = options.isTrusted || (() => true);
        this._isAgentEnabled = options.isAgentEnabled || (() => true);
        this._isFullAccess = options.isFullAccess || (() => false);
    }

    isFullAccess() {
        return Boolean(this._isTrusted() && this._isAgentEnabled() && this._isFullAccess());
    }

    /**
     * @param {{
     *   connection?: any,
     *   requiresConnection?: boolean,
     *   verifiedConnection?: boolean,
     *   hasRememberedGrant?: boolean,
     *   confirmedOnce?: boolean
     * }} [options]
     */
    evaluate(options = {}) {
        const requiresConnection = options.requiresConnection === true;
        const verifiedConnection =
            options.verifiedConnection !== undefined
                ? Boolean(options.verifiedConnection)
                : requiresConnection
                  ? canExecuteOnVerifiedConnection(options.connection)
                  : true;
        return evaluateAgentAuthorization({
            trusted: Boolean(this._isTrusted()),
            agentEnabled: Boolean(this._isAgentEnabled()),
            fullAccess: Boolean(this._isFullAccess()),
            hasRememberedGrant: Boolean(options.hasRememberedGrant),
            confirmedOnce: Boolean(options.confirmedOnce),
            requiresConnection,
            verifiedConnection
        });
    }

    canRememberGrant(connection) {
        return canRememberWrite(connection);
    }

    canExecuteOnVerifiedConnection(connection) {
        return canExecuteOnVerifiedConnection(connection);
    }
}

function resolvePolicy(options = {}) {
    if (options.policy && typeof options.policy.evaluate === "function") return options.policy;
    return new AgentAuthorizationPolicy({ isFullAccess: options.fullAccess || (() => false) });
}

/**
 * @param {object} target
 * @param {{ policy?: AgentAuthorizationPolicy, fullAccess?: () => boolean }} [options]
 * @returns {AgentAuthorizationPolicy}
 */
function attachAuthorizationPolicy(target, options = {}) {
    let policy = resolvePolicy(options);
    let fullAccessFn = () => policy.isFullAccess();
    Object.defineProperty(target, "policy", {
        get: () => policy,
        set: (next) => {
            policy = resolvePolicy({ policy: next });
            fullAccessFn = () => policy.isFullAccess();
        },
        enumerable: true,
        configurable: true
    });
    Object.defineProperty(target, "fullAccess", {
        get: () => fullAccessFn,
        set: (fn) => {
            fullAccessFn = typeof fn === "function" ? fn : () => false;
            policy = new AgentAuthorizationPolicy({ isFullAccess: fullAccessFn });
        },
        enumerable: true,
        configurable: true
    });
    return policy;
}

function requireAgentAccess(policy, options = {}) {
    const verdict = policy.evaluate(options);
    if (verdict.decision === "deny") {
        const untrusted = verdict.reason === "workspace_untrusted";
        throw Object.assign(new Error(untrusted ? "Workspace is not trusted" : "Agent access is disabled"), {
            code: untrusted ? "WORKSPACE_UNTRUSTED" : "AGENT_ACCESS_DISABLED",
            stage: "authorize"
        });
    }
    return verdict;
}

module.exports = {
    requireAgentAccess,
    AgentAuthorizationPolicy,
    evaluateAgentAuthorization,
    resolvePolicy,
    attachAuthorizationPolicy,
    canRememberGrant: canRememberWrite,
    canExecuteOnVerifiedConnection
};
