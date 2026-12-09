"use strict";
const { probeFamily } = require("../hardware/probeConnection");
const { normalizeTargetIdentity } = require("../chip/targetIdentity");

// The workspace's physical probe: the device a user picked in the sidebar. It is kept in workspace state (per
// machine), never in settings, so a USB serial is not committed with .vscode/settings.json. In automatic mode no
// probe is kept: an "auto" record holds the target chip the last operation verified, and a "success" record only
// the interface script last used. Records of older releases ("success", v1 and v2) named the probe that last
// connected, which this release does not keep; their serial and device are dropped, so automatic mode applies.
const SELECTED_PROBE_KEY = "mcu.selectedProbe";
// Recover the connection choice for workspaces that have yet to write the current record.
const LEGACY_SUCCESS_KEY = "mcu.successfulProbeConnection";

function normalizeSelection(value) {
    if (!value || typeof value !== "object" || ![1, 2, 3].includes(value.version)) return null;
    if (typeof value.probe !== "string" || !value.probe) return null;
    const auto = value.version === 3 && value.source === "auto";
    const user = value.version === 3 && value.source === "user";
    const chip = auto ? normalizeTargetIdentity(value.chip) : null;
    if (auto && (!chip || typeof value.target !== "string" || !value.target)) return null;
    return {
        version: 3,
        probe: value.probe,
        probeSerial: user && typeof value.probeSerial === "string" ? value.probeSerial : "",
        // Stored profiles are fingerprints, not profile objects; derive the family from the script name.
        family:
            (value.version === 3 && typeof value.family === "string" && value.family) ||
            probeFamily({ probe: value.probe }),
        deviceId: user && typeof value.deviceId === "string" ? value.deviceId : "",
        ...(typeof value.profile === "string" && value.profile ? { profile: value.profile } : {}),
        source: auto ? "auto" : user ? "user" : "success",
        ...(auto ? { target: value.target, chip } : {})
    };
}

class ProbeSelectionStore {
    constructor(workspaceState) {
        this.state = workspaceState;
    }

    get() {
        return (
            normalizeSelection(this.state.get(SELECTED_PROBE_KEY)) ||
            normalizeSelection(this.state.get(LEGACY_SUCCESS_KEY))
        );
    }

    async set(value) {
        const selection = normalizeSelection({ ...value, version: 3 });
        if (!selection)
            throw Object.assign(new Error("A probe selection needs its interface configuration"), {
                code: "PROBE_SELECTION_INVALID"
            });
        await this.state.update(SELECTED_PROBE_KEY, selection);
        return selection;
    }

    async clear() {
        await this.state.update(LEGACY_SUCCESS_KEY, undefined);
        await this.state.update(SELECTED_PROBE_KEY, undefined);
    }
}

module.exports = { ProbeSelectionStore, normalizeSelection, SELECTED_PROBE_KEY, LEGACY_SUCCESS_KEY };
