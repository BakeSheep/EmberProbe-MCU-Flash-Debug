"use strict";

const PROBE_OPERATIONS = Object.freeze([
    "download",
    "liveWatch",
    "liveStart",
    "chipInfo",
    "agentRead",
    "rtt",
    "debugStart",
    "debugServer",
    "externalDebug",
    "targetScan",
    "driverSwitch",
    "backendSetup"
]);

const IDLE_COMPATIBLE_OWNERS = Object.freeze({
    liveWatch: "liveStart",
    liveStart: "liveWatch"
});

function idleMatches(entry, name) {
    return entry.operation === name || IDLE_COMPATIBLE_OWNERS[entry.operation] === name;
}

class ProbeCoordinator {
    /** @param {(state: Record<string, boolean>) => void} [onChange] */
    constructor(onChange = () => {}) {
        this._state = new Map(PROBE_OPERATIONS.map((name) => [name, null]));
        this.onChange = onChange;
        this.closed = false;
        this._idle = null;
        this._idleClosing = null;
    }

    // Extension shutdown: existing leases still release, but nothing may start a new probe process.
    close() {
        this.closed = true;
        this.releaseIdle();
    }

    // Retain an inactive handle only on behalf of its current owner. A different
    // operation must be able to open the device immediately after acquire().
    retainIdle(operation, release) {
        if (this.closed || !this.isActive(operation)) return null;
        this.releaseIdle();
        const entry = { operation, release };
        this._idle = entry;
        return () => {
            if (this._idle === entry) this._idle = null;
        };
    }

    releaseIdle() {
        const entry = this._idle;
        this._idle = null;
        const result = entry?.release();
        if (result && typeof result.then === "function") {
            const tracked = Promise.resolve(result).finally(() => {
                if (this._idleClosing === tracked) this._idleClosing = null;
            });
            this._idleClosing = tracked;
        }
    }

    get idleClosing() {
        return Boolean(this._idleClosing);
    }

    async waitForIdleRelease() {
        while (this._idleClosing) await this._idleClosing;
    }

    _validate(name) {
        if (!this._state.has(name)) {
            throw Object.assign(new Error(`Unknown probe operation: ${name}`), {
                code: "INVALID_PROBE_OPERATION",
                operation: name
            });
        }
    }

    _busy(requestedOperation, activeOperation = this.firstActive()) {
        return Object.assign(
            new Error(`The debug probe is busy with ${activeOperation}; cannot start ${requestedOperation}`),
            {
                code: "PROBE_BUSY",
                requestedOperation,
                activeOperation,
                details: { activeOperation, requestedOperation },
                retryable: true
            }
        );
    }

    acquire(name) {
        this._validate(name);
        if (this.closed)
            throw Object.assign(new Error(`The extension is shutting down; cannot start ${name}`), {
                code: "PROBE_BUSY",
                requestedOperation: name,
                activeOperation: "shutdown",
                details: { activeOperation: "shutdown", requestedOperation: name },
                retryable: false
            });
        if (this.anyActive()) throw this._busy(name);
        if (this._idle && !idleMatches(this._idle, name)) this.releaseIdle();
        const lease = new ProbeLease(this, name);
        this._state.set(name, lease);
        this.onChange(this.snapshot());
        return lease;
    }

    tryAcquire(name) {
        this._validate(name);
        if (this.closed || this.anyActive()) return null;
        return this.acquire(name);
    }

    // Rejects as acquire(name) would once the `yielding` holders have released, without taking anything: a caller
    // checks this before it asks a holder to give up the probe for an operation that cannot start anyway.
    assertAvailable(name, yielding = []) {
        this._validate(name);
        const blocking = this.firstActive(PROBE_OPERATIONS.filter((operation) => !yielding.includes(operation)));
        if (blocking) throw this._busy(name, blocking);
    }

    _transition(lease, nextOperation) {
        this._validate(nextOperation);
        if (lease.released || this._state.get(lease.operation) !== lease) {
            throw Object.assign(new Error(`Probe lease for ${lease.operation} is no longer active`), {
                code: "STALE_PROBE_LEASE",
                operation: lease.operation
            });
        }
        this._state.set(lease.operation, null);
        lease.released = true;
        if (this._idle && !idleMatches(this._idle, nextOperation)) this.releaseIdle();
        const next = new ProbeLease(this, nextOperation);
        this._state.set(nextOperation, next);
        this.onChange(this.snapshot());
        return next;
    }

    _release(lease) {
        if (lease.released) return false;
        if (this._state.get(lease.operation) !== lease) {
            lease.released = true;
            return false;
        }
        this._state.set(lease.operation, null);
        lease.released = true;
        this.onChange(this.snapshot());
        return true;
    }

    isActive(name) {
        this._validate(name);
        return this._state.get(name) !== null;
    }

    firstActive(names = PROBE_OPERATIONS) {
        for (const name of names) {
            this._validate(name);
            if (this._state.get(name) !== null) return name;
        }
        return null;
    }

    anyActive(names = PROBE_OPERATIONS) {
        return this.firstActive(names) !== null;
    }

    snapshot() {
        return Object.fromEntries(PROBE_OPERATIONS.map((name) => [name, this._state.get(name) !== null]));
    }

    reset() {
        this.releaseIdle();
        for (const name of PROBE_OPERATIONS) {
            const lease = this._state.get(name);
            if (lease) lease.released = true;
            this._state.set(name, null);
        }
        this.onChange(this.snapshot());
    }
}

class ProbeLease {
    constructor(coordinator, operation) {
        this._coordinator = coordinator;
        this.operation = operation;
        this.released = false;
    }

    transition(nextOperation) {
        return this._coordinator._transition(this, nextOperation);
    }

    release() {
        return this._coordinator._release(this);
    }
}

module.exports = { ProbeCoordinator, ProbeLease, PROBE_OPERATIONS };
