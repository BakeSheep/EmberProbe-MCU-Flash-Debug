"use strict";

const { configuredBackend, NATIVE_LIMITS, nativeFlashLimit } = require("./hardwareBackend");

class SamplingConfiguration {
    constructor({ host, vscode }) {
        this.host = host;
        this.vscode = vscode;
        this.activeBackend = configuredBackend(vscode.workspace.getConfiguration("emberprobe"));
    }
    status() {
        const config = this.vscode.workspace.getConfiguration("emberprobe");
        const requested = configuredBackend(config);
        const busy = !!(this.host._probeCoordinator?.anyActive?.() || this.host._debugBridge?.hasAnySession);
        if (!busy) this.activeBackend = requested;
        const flash =
            this.activeBackend === "probe-rs"
                ? nativeFlashLimit(
                      config.get("probeRsChip", ""),
                      config.get("probeRsTargetDescription", ""),
                      config.get("transport", "auto")
                  )
                : undefined;
        return {
            type: "backendStatus",
            backend: this.activeBackend,
            pending: requested !== this.activeBackend,
            unavailable:
                this.activeBackend === "probe-rs"
                    ? {
                          ...NATIVE_LIMITS,
                          ...(flash ? { flash } : {}),
                          ...(config.get("probeRsChip", "") ? {} : { debug: "native.chipRequired" })
                      }
                    : {},
            legacy:
                requested === "openocd" &&
                config.get("samplingBackend", "") === "probe-rs" &&
                !config.inspect?.("backend")?.workspaceValue
        };
    }
    assertAvailable(feature) {
        const { backend, pending, unavailable } = this.status();
        const key = pending ? "backend.switchPending" : unavailable[feature];
        if (!key) return;
        throw Object.assign(new Error(this.host._t(key)), {
            code: pending ? "PROBE_CONFIGURATION_BUSY" : "BACKEND_UNSUPPORTED",
            i18nKey: key,
            details: { backend, feature, action: pending ? "stopProbeSession" : "switchToOpenOcd" }
        });
    }
    async selectBackend(preferred) {
        this.host._assertConnectionEditable({ mcu: true });
        const config = this.vscode.workspace.getConfiguration("emberprobe");
        const current = configuredBackend(config);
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
        if (configuredBackend(this.vscode.workspace.getConfiguration("emberprobe")) !== current) return null;
        await config.update("backend", selected.value, this.vscode.ConfigurationTarget.Workspace);
        await this.host.updateView();
        return true;
    }
    async selectChip() {
        this.host._assertConnectionEditable({ mcu: true });
        const config = this.vscode.workspace.getConfiguration("emberprobe");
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
