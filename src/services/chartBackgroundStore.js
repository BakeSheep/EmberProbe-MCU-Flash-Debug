"use strict";
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const Icon = require("../webview/liveWatch/backgroundIcon");
const KEY = "emberprobe.chartBackground.v2";

class ChartBackgroundStore {
    constructor(state) {
        this.state = state;
        this.writer = randomUUID();
        this.revision = 0;
        this.confirmed = null;
        this.pending = Promise.resolve();
    }
    snapshot() {
        const saved = this.state?.get(KEY);
        // The host can deliver an earlier successful write after update() resolves.
        // Revisions are local to a writer. Another window's edits remain authoritative.
        if (this.confirmed && saved?.writer === this.writer && saved.revision <= this.revision) return this.confirmed;
        if (saved && saved.writer !== this.writer) this.confirmed = saved;
        return (
            saved ??
            this.confirmed ?? {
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
            const next = { ...previous, [field]: value, writer: this.writer, revision: this.revision + 1 };
            await this.state.update(KEY, next);
            const actual = this.state.get(KEY);
            if (!isDeepStrictEqual(actual, next)) {
                // Retry a rollback once. Never replace a distinct edit from another window.
                if (actual == null || actual.writer === this.writer || isDeepStrictEqual(actual, previous))
                    await this.state.update(KEY, next);
                if (!isDeepStrictEqual(this.state.get(KEY), next))
                    throw new Error("Background storage changed during save");
            }
            this.revision = next.revision;
            this.confirmed = next;
            return value;
        });
        this.pending = write.catch(() => {});
        return write;
    }
}
module.exports = { ChartBackgroundStore };
