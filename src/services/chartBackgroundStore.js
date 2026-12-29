"use strict";
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const Icon = require("../webview/liveWatch/backgroundIcon");
const KEY = "emberprobe.chartBackground.v2";

class ChartBackgroundStore {
    constructor(state) {
        this.state = state;
        this.writer = randomUUID();
        this.pending = Promise.resolve();
    }
    snapshot() {
        return (
            this.state?.get(KEY) ?? {
                icon: this.state?.get("emberprobe.chartBackgroundIcon.v1") ?? null,
                enabled: this.state?.get("emberprobe.chartBackgroundIcon.visibility") ?? null
            }
        );
    }
    read() {
        try {
            return Icon.validate(this.snapshot().icon);
        } catch {
            return null;
        }
    }
    update(icon) {
        return this.write("icon", icon === null ? null : Icon.validate(icon));
    }
    enabled() {
        return this.snapshot().enabled ?? undefined;
    }
    setEnabled(enabled) {
        return this.write("enabled", enabled ?? null);
    }
    write(field, value) {
        const write = this.pending.then(async () => {
            if (!this.state) throw new Error("Background storage unavailable");
            // A delayed global-state notification can restore an older snapshot while update
            // is pending. Commit the shape with its visibility and verify the pair before broadcasting.
            const previous = this.snapshot();
            const next = { ...previous, [field]: value, writer: this.writer };
            await this.state.update(KEY, next);
            const actual = this.state.get(KEY);
            if (!isDeepStrictEqual(actual, next)) {
                // Retry a rollback once. Never replace a distinct edit from another window.
                if (actual == null || actual.writer === this.writer || isDeepStrictEqual(actual, previous))
                    await this.state.update(KEY, next);
                if (!isDeepStrictEqual(this.state.get(KEY), next))
                    throw new Error("Background storage changed during save");
            }
            return value;
        });
        this.pending = write.catch(() => {});
        return write;
    }
}
module.exports = { ChartBackgroundStore };
