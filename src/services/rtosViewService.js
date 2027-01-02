"use strict";

const { unwrapResponse } = require("./debugSessionBridge");

// A paused variable write is short; a refresh that arrives during it waits rather than reporting an error.
const WRITE_WAIT_MS = 2000;

class RtosViewService {
    constructor(bridge, options = {}) {
        this.bridge = bridge;
        this.isBackendUnsupported = options.isBackendUnsupported || (() => false);
        this.pending = null;
    }
    unsupportedByBackend(session = this.bridge.activeSession) {
        if (!session) return !!this.isBackendUnsupported();
        if (typeof session.configuration?.__emberprobeCapabilities?.rtos === "boolean") {
            return session.configuration.__emberprobeCapabilities.rtos === false;
        }
        return session.configuration?.__emberprobeNativeDebug === true;
    }
    status() {
        const status = this.bridge.agentStatus();
        const backendUnsupported = this.unsupportedByBackend();
        return {
            type: "rtosDebugStatus",
            state: status.state,
            stopEpoch: status.epoch,
            inspectionEpoch: this.bridge.inspectionEpoch || 0,
            sessionId: status.session?.id || "",
            supported: !backendUnsupported && this.bridge.activeSession?.type === "emberprobe",
            backendUnsupported,
            busy: !!this.bridge.replBusy,
            sessions: backendUnsupported ? [] : status.sessions || []
        };
    }
    async _writeIdle() {
        const deadline = Date.now() + WRITE_WAIT_MS;
        while (this.bridge.writing && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    async refresh(includeStackUsage = true, task = undefined) {
        if (this.unsupportedByBackend())
            throw Object.assign(new Error("RTOS task inspection is unavailable with the active debug backend"), {
                code: "BACKEND_UNSUPPORTED",
                i18nKey: "backend.rtos"
            });
        if (this.bridge.writing) await this._writeIdle();
        if (this.bridge.replBusy)
            throw Object.assign(new Error("Wait for the GDB console command before refreshing RTOS tasks"), {
                code: "DEBUG_CONTROL_BUSY"
            });
        const session = this.bridge.assertUniqueSession();
        if (this.unsupportedByBackend(session))
            throw Object.assign(new Error("RTOS task inspection is unavailable with the active debug backend"), {
                code: "BACKEND_UNSUPPORTED",
                i18nKey: "backend.rtos"
            });
        const epoch = this.bridge.stopEpoch;
        const inspectionEpoch = this.bridge.inspectionEpoch || 0;
        if (session.type !== "emberprobe")
            throw Object.assign(new Error("RTOS task snapshots require the native EmberProbe debugger"), {
                code: "DEBUG_INSPECTION_UNSUPPORTED"
            });
        if (!this.bridge.paused || this.bridge.transitionKind)
            throw Object.assign(new Error("Pause the debugger to refresh RTOS tasks"), {
                code: this.bridge.transitionKind ? "DEBUG_STATE_TRANSITION" : "TARGET_NOT_PAUSED"
            });
        if (this.bridge.writing)
            throw Object.assign(new Error("Wait for the memory write before refreshing RTOS tasks"), {
                code: "DEBUG_CONTROL_BUSY"
            });
        const taskKey = typeof task === "string" && task ? `:${task}` : "";
        const key = `${session.id}:${epoch}:${inspectionEpoch}:${includeStackUsage ? "stack" : "tasks"}${taskKey}`;
        if (this.pending?.key === key) return this.pending.promise;
        const request = { includeStackUsage, ...(taskKey ? { task } : {}) };
        const promise = session.customRequest("emberprobe.rtosSnapshot", request).then(async (value) => {
            await this._writeIdle();
            if (
                session !== this.bridge.activeSession ||
                !this.bridge.paused ||
                this.bridge.transitionKind ||
                this.bridge.replBusy ||
                epoch !== this.bridge.stopEpoch ||
                inspectionEpoch !== (this.bridge.inspectionEpoch || 0) ||
                this.bridge.writing
            )
                throw Object.assign(new Error("Stale RTOS snapshot; refresh after stopping"), {
                    code: "DEBUG_INSPECTION_STALE"
                });
            return {
                type: "rtosSnapshot",
                ...unwrapResponse(value),
                sessionId: session.id,
                stopEpoch: epoch,
                inspectionEpoch
            };
        });
        this.pending = { key, promise };
        try {
            return await promise;
        } finally {
            if (this.pending?.promise === promise) this.pending = null;
        }
    }
}

module.exports = { RtosViewService };
