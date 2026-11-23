"use strict";

const { configuredBackend, NATIVE_LIMITS, nativeFlashLimit, HARDWARE_FEATURES } = require("./hardwareBackend");

const reasonAction = {
    "native.chipRequired": "selectChip",
    "backend.flashSwd": "configureTransport",
    "backend.helperUnavailable": "installHelper",
    "backend.helperPackageInvalid": "installHelper"
};

class SamplingConfiguration {
    constructor({ host, vscode }) {
        this.host = host;
        this.vscode = vscode;
        this.requestedBackend = configuredBackend(vscode.workspace.getConfiguration("emberprobe"));
        this.activeBackend = this.requestedBackend;
        this.generation = 0;
    }
    observeBackend(requested) {
        if (requested === this.requestedBackend) return;
        this.requestedBackend = requested;
        this.generation++;
        this.host._writeAuthorization?.confirmations.clear();
        this.host._peripheralWriteAuthorization?.confirmations.clear();
        this.host._rttInputAuthorization?.confirmations.clear();
        this.host._flashAuthorization?.confirmations.clear();
    }
    currentGeneration() {
        this.observeBackend(configuredBackend(this.vscode.workspace.getConfiguration("emberprobe")));
        return this.generation;
    }
    status() {
        const config = this.vscode.workspace.getConfiguration("emberprobe");
        const requested = configuredBackend(config);
        this.observeBackend(requested);
        const busy = !!(this.host._probeCoordinator?.anyActive?.() || this.host._debugBridge?.hasAnySession);
        if (!busy) this.activeBackend = requested;
        const backend = this.activeBackend;
        const pending = requested !== backend;
        const reasons = backend === "probe-rs" ? this.nativeReasons(config) : {};
        const capabilities = Object.fromEntries(
            HARDWARE_FEATURES.map((feature) => {
                const reason = pending ? "backend.switchPending" : reasons[feature];
                const action = pending ? "stopProbeSession" : reason && (reasonAction[reason] || "switchToOpenOcd");
                const state = pending || reasonAction[reason] ? "blocked" : reason ? "unsupported" : "available";
                return [feature, { state, backend, reason: reason || null, action: action || null }];
            })
        );
        return {
            type: "backendStatus",
            backend,
            pending,
            chip: config.get("probeRsChip", ""),
            capabilities,
            legacy:
                requested === "openocd" &&
                config.get("samplingBackend", "") === "probe-rs" &&
                !config.inspect?.("backend")?.workspaceValue
        };
    }
    nativeReasons(config) {
        const chip = config.get("probeRsChip", "");
        const flash =
            chip === "STM32C593RGT6"
                ? "backend.c593Flash"
                : nativeFlashLimit(chip, config.get("probeRsTargetDescription", ""), config.get("transport", "auto"));
        const helper = this.host._nativeSamplingService?.helperIssue?.(config, this.host._commandContext().cwd);
        const connection = !chip ? "native.chipRequired" : helper;
        return {
            ...NATIVE_LIMITS,
            ...(flash || helper ? { flash: flash || helper } : {}),
            ...(connection
                ? {
                      debug: connection,
                      sampling: connection,
                      rtt: connection,
                      variables: connection,
                      peripherals: connection,
                      chip: connection
                  }
                : {})
        };
    }
    assertAvailable(feature) {
        const status = this.status();
        const capability = status.capabilities[feature];
        if (!capability || capability.state === "available") return;
        const { reason, action } = capability;
        throw Object.assign(new Error(this.host._t(reason)), {
            code: status.pending
                ? "PROBE_CONFIGURATION_BUSY"
                : capability.state === "blocked"
                  ? "BACKEND_BLOCKED"
                  : "BACKEND_UNSUPPORTED",
            i18nKey: reason,
            details: { ...capability, feature, action }
        });
    }
    assertGeneration(generation, feature = "") {
        if (generation !== this.currentGeneration())
            throw Object.assign(new Error(this.host._t("backend.configurationChanged")), {
                code: "PROBE_CONFIGURATION_CHANGED",
                i18nKey: "backend.configurationChanged"
            });
        this.assertAvailable(feature);
    }
    async selectBackend(preferred) {
        this.host._assertConnectionEditable({ mcu: true });
        const config = this.vscode.workspace.getConfiguration("emberprobe");
        const current = configuredBackend(config);
        const generation = this.currentGeneration();
        const options = [
            { label: "OpenOCD", value: "openocd", description: this.host._t("native.openocdFeatures") },
            { label: "probe-rs", value: "probe-rs", description: this.host._t("native.ramFeatures") }
        ];
        for (const option of options) option.picked = option.value === current;
        const selected = preferred
            ? options.find((option) => option.value === preferred)
            : await this.vscode.window.showQuickPick(options, {
                  placeHolder: this.host._t("native.chooseBackend")
              });
        if (!selected) return null;
        this.host._assertConnectionEditable({ mcu: true });
        if (generation !== this.currentGeneration()) return null;
        await config.update("backend", selected.value, this.vscode.ConfigurationTarget.Workspace);
        await this.host.updateView();
        return true;
    }
    async selectChip() {
        this.host._assertConnectionEditable({ mcu: true });
        const config = this.vscode.workspace.getConfiguration("emberprobe");
        const generation = this.currentGeneration();
        const current = config.get("probeRsChip", "");
        const description = config.get("probeRsTargetDescription", "");
        const helper = config.get("probeRsNativePath", "");
        const chips = await this.host._nativeSamplingService.listChips(this.host._commandContext().cwd);
        this.host._assertConnectionEditable({ mcu: true });
        const options = chips.map((chip) => ({
            label: chip.name,
            description: chip.family,
            detail: chip.core,
            picked: chip.name === current
        }));
        // Keep the current target at the top without guessing a model from an OpenOCD family script.
        options.sort((a, b) => Number(b.picked) - Number(a.picked) || a.label.localeCompare(b.label));
        const selected = await this.vscode.window.showQuickPick(options, {
            placeHolder: this.host._t("native.chooseChip"),
            matchOnDescription: true,
            matchOnDetail: true
        });
        if (!selected) return null;
        this.host._assertConnectionEditable({ mcu: true });
        const latest = this.vscode.workspace.getConfiguration("emberprobe");
        if (
            generation !== this.currentGeneration() ||
            latest.get("probeRsChip", "") !== current ||
            latest.get("probeRsTargetDescription", "") !== description ||
            latest.get("probeRsNativePath", "") !== helper
        )
            return null;
        await config.update("probeRsChip", selected.label, this.vscode.ConfigurationTarget.Workspace);
        await this.host.updateView();
        return true;
    }
}
module.exports = { SamplingConfiguration };
