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
    "nearDapSetup"
]);

class ProbeCoordinator {
    /** @param {(state: Record<string, boolean>) => void} [onChange] */
    constructor(onChange = () => {}) {
        this._state = new Map(PROBE_OPERATIONS.map((name) => [name, null]));
        this.onChange = onChange;
        this.closed = false;
    }

    // Extension shutdown: existing leases still release, but nothing may start a new probe process.
    close() {
        this.closed = true;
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
                retryable: false
            });
        if (this.anyActive()) throw this._busy(name);
        const lease = new ProbeLease(this, name);
        this._state.set(name, lease);
        this.onChange(this.snapshot());
        return lease;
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
