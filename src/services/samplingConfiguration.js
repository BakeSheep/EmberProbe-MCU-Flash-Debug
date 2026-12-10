"use strict";

const path = require("path");
const { CACHE_KEYS } = require("../cacheKeys");
const { cubeMxChipModels, matchingProbeRsChips } = require("../autoDetect");
const { normalizeSerialPortName } = require("../nearDapSerial");
const { parseNearDapWifiHost } = require("../nearDapProtocol");
const { NearDapActions } = require("./nearDapActions");
const {
    configuredBackend,
    configuredNativeHelper,
    NATIVE_LIMITS,
    nativeFlashLimit,
    HARDWARE_FEATURES
} = require("./hardwareBackend");

const AUTO_DETECT_COMMAND = "mcu-vscode.autoDetect";
const reasonAction = {
    "native.chipRequired": "selectChip",
    "backend.flashSwd": "configureTransport",
    "backend.helperAbsolutePath": "configureHelper",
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
        this.host._notices?.clear("config", AUTO_DETECT_COMMAND);
    }
    currentGeneration() {
        if (this.host._backendRouter) return this.host._backendRouter.currentGeneration();
        this.observeBackend(configuredBackend(this.vscode.workspace.getConfiguration("emberprobe")));
        return this.generation;
    }
    _nearDapState(config) {
        const mode = String(config.get("nearDap.mode", "sle") || "sle")
            .trim()
            .toLowerCase();
        const port = normalizeSerialPortName(config.get("nearDap.port", ""));
        const wifiRaw = String(config.get("nearDap.wifiHost", "") || "").trim();
        let wifiTarget = null;
        if (wifiRaw) {
            try {
                wifiTarget = parseNearDapWifiHost(wifiRaw);
            } catch {
                wifiTarget = null;
            }
        }
        const isWifi = mode === "wifi" && Boolean(wifiTarget);
        const nearDapPort = isWifi ? "" : port;
        const nearDapWifiHost = isWifi ? wifiTarget.address : "";
        const nearDapLabel = isWifi ? `Wi-Fi ${wifiTarget.address}` : port;
        return {
            mode: mode === "wired" ? "wired" : mode === "wifi" ? "wifi" : "sle",
            active: Boolean(nearDapLabel),
            isWifi,
            nearDapPort,
            nearDapWifiHost,
            nearDapLabel,
            wifiRaw,
            wifiTarget
        };
    }
    status() {
        const config = this.vscode.workspace.getConfiguration("emberprobe");
        const requested = configuredBackend(config);
        const router = this.host._backendRouter;
        if (router) {
            const status = router.status();
            const nearDap = this._nearDapState(config);
            return {
                ...status,
                chip: config.get("probeRsChip", ""),
                ...(nearDap.active ? { nearDapMode: nearDap.mode } : {}),
                ...(nearDap.nearDapPort ? { nearDapPort: nearDap.nearDapPort } : {}),
                ...(nearDap.nearDapWifiHost ? { nearDapWifiHost: nearDap.nearDapWifiHost } : {}),
                ...(nearDap.nearDapLabel ? { nearDapLabel: nearDap.nearDapLabel } : {}),
                capabilities: {
                    ...status.capabilities,
                    chip: status.capabilities.chipInfo,
                    fault: status.capabilities.faultRead
                },
                legacy: this.hasLegacySetting(config, status.requestedBackend)
            };
        }
        this.observeBackend(requested);
        const busy = !!(this.host._probeCoordinator?.anyActive?.() || this.host._debugBridge?.hasAnySession);
        if (!busy) this.activeBackend = requested;
        const backend = this.activeBackend;
        const pending = requested !== backend;
        const reasons = backend === "probe-rs" ? this.nativeReasons(config) : {};
        const capabilities = Object.fromEntries(
            HARDWARE_FEATURES.map((feature) => {
                const reason = pending ? "backend.switchPending" : reasons[feature];
                const action = pending
                    ? "stopProbeSession"
                    : reason && (reasonAction[reason] || (feature === "flash" ? null : "switchToOpenOcd"));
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
            legacy: this.hasLegacySetting(config, requested)
        };
    }
    hasLegacySetting(config, requested) {
        return (
            requested === "openocd" &&
            config.get("samplingBackend", "") === "probe-rs" &&
            !config.inspect?.("backend")?.workspaceValue
        );
    }
    nativeReasons(config) {
        const chip = config.get("probeRsChip", "");
        const flash = nativeFlashLimit(
            chip,
            config.get("probeRsTargetDescription", ""),
            config.get("transport", "auto")
        );
        const helper = this.host._nativeSamplingService?.helperIssue?.(config);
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
        const router = this.host._backendRouter;
        if (router && feature)
            return router.assertAvailable({ chip: "chipInfo", fault: "faultRead" }[feature] || feature);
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
    _nearDapActions() {
        return this.host._nearDapActions || new NearDapActions(this.host, { vscode: this.vscode });
    }
    async selectBackend(preferred) {
        this.host._assertConnectionEditable({ mcu: true });
        const config = this.vscode.workspace.getConfiguration("emberprobe");
        const current = configuredBackend(config);
        const nearDap = this._nearDapState(config);
        const hasNearDap = Boolean(this.host._backendRouter?.getBackend?.("near-dap"));
        const generation = this.currentGeneration();
        const options = [
            { label: "OpenOCD", value: "openocd", description: this.host._t("native.openocdFeatures") },
            { label: "probe-rs", value: "probe-rs", description: this.host._t("native.ramFeatures") },
            ...(hasNearDap
                ? [{ label: "Near-DAP", value: "near-dap", description: this.host._t("native.nearDapFeatures") }]
                : [])
        ];
        for (const option of options) {
            option.picked = nearDap.active ? option.value === "near-dap" : option.value === current;
        }
        const selected = preferred
            ? options.find((option) => option.value === preferred)
            : await this.vscode.window.showQuickPick(options, {
                  placeHolder: this.host._t("native.chooseBackend")
              });
        if (!selected) return null;
        this.host._assertConnectionEditable({ mcu: true });
        if (generation !== this.currentGeneration()) return null;
        if (selected.value === "near-dap") {
            return this._nearDapActions().configureConnection();
        }
        if (normalizeSerialPortName(config.get("nearDap.port", ""))) {
            await config.update("nearDap.port", "", this.vscode.ConfigurationTarget.Workspace);
        }
        if (nearDap.mode === "wifi") {
            await config.update("nearDap.mode", "sle", this.vscode.ConfigurationTarget.Workspace);
        }
        await config.update("backend", selected.value, this.vscode.ConfigurationTarget.Workspace);
        if (nearDap.active) {
            this.host.connectionConfigurationChanged?.();
            await this.host._connectedProbes?.refresh?.();
        }
        await this.host.updateView();
        return true;
    }
    chipChoiceSettings(config = this.vscode.workspace.getConfiguration("emberprobe")) {
        return {
            generation: this.currentGeneration(),
            chip: config.get("probeRsChip", ""),
            description: config.get("probeRsTargetDescription", ""),
            helper: configuredNativeHelper(config),
            cwd: this.host._commandContext().cwd
        };
    }
    isCurrentChipChoice(settings) {
        const current = this.chipChoiceSettings();
        return Object.keys(settings).every((key) => settings[key] === current[key]);
    }
    async saveChip(config, chip) {
        await config.update("probeRsChip", chip, this.vscode.ConfigurationTarget.Workspace);
        if (configuredBackend(config) === "probe-rs") this.host._notices?.clear("config", AUTO_DETECT_COMMAND);
        await this.host.updateView();
    }
    canEditChip(interactive) {
        try {
            this.host._assertConnectionEditable({ mcu: true });
            return true;
        } catch (error) {
            if (interactive) throw error;
            return false;
        }
    }
    async detectChip(interactive) {
        const config = this.vscode.workspace.getConfiguration("emberprobe");
        const settings = this.chipChoiceSettings(config);
        if ((!interactive && settings.chip) || !this.canEditChip(interactive)) return null;
        const workspaceState = this.host._context.workspaceState;
        const ioc = await this.host._cubemxConfiguration.detectIoc({ interactive, preferSelected: true });
        const selectedProject = workspaceState.get(CACHE_KEYS.iocPath, "");
        const models = ioc ? await cubeMxChipModels(ioc).catch(() => []) : [];
        const model = models.length === 1 && models[0].length <= 128 ? models[0] : "";
        if (!this.isCurrentChipChoice(settings)) return null;
        const chips = model ? await this.host._nativeSamplingService.listChips(settings.cwd) : [];
        const matches = matchingProbeRsChips(model, chips);
        const [match] = matches;
        // The saved canonical name must also resolve to one catalog entry.
        const unique = matches.length === 1 && matchingProbeRsChips(match.name.toUpperCase(), chips).length === 1;
        if (
            selectedProject !== workspaceState.get(CACHE_KEYS.iocPath, "") ||
            !this.isCurrentChipChoice(settings) ||
            !this.canEditChip(interactive)
        )
            return null;
        if (!unique) {
            if (interactive) this.reportChipDetectionFallback(ioc, model, models.length > 1 || matches.length > 0);
            return null;
        }
        const chip = match.name;
        if (settings.chip !== chip) await this.saveChip(config, chip);
        if (interactive)
            this.host._notices.notify("config", AUTO_DETECT_COMMAND, {
                level: "success",
                key: "native.detectedChip",
                params: { chip, project: path.basename(ioc) }
            });
        return true;
    }
    reportChipDetectionFallback(ioc, model, ambiguous) {
        const key = !ioc
            ? "native.detectNoProject"
            : ambiguous
              ? "native.detectAmbiguousChip"
              : model
                ? "native.detectNoMatch"
                : "native.detectNoModel";
        this.host._notices.notify("config", AUTO_DETECT_COMMAND, {
            level: "warning",
            key,
            params: { model, project: ioc ? path.basename(ioc) : "" },
            actions: [{ label: { key: "native.pickChip" }, command: "mcu-vscode.selectProbeRsChip", primary: true }],
            quiet: true
        });
    }
    async selectChip() {
        this.canEditChip(true);
        const config = this.vscode.workspace.getConfiguration("emberprobe");
        const settings = this.chipChoiceSettings(config);
        const chips = await this.host._nativeSamplingService.listChips(settings.cwd);
        this.canEditChip(true);
        const unique = new Map(chips.map((chip) => [chip.name, chip]));
        const options = [...unique.values()].map((chip) => ({
            label: chip.name,
            description: chip.family,
            detail: chip.core,
            picked: chip.name === settings.chip
        }));
        // Keep the current target at the top without guessing a model from an OpenOCD family script.
        options.sort((a, b) => Number(b.picked) - Number(a.picked) || a.label.localeCompare(b.label));
        const selected = await this.vscode.window.showQuickPick(options, {
            placeHolder: this.host._t("native.chooseChip"),
            matchOnDescription: true,
            matchOnDetail: true
        });
        if (!selected) return null;
        this.canEditChip(true);
        if (!this.isCurrentChipChoice(settings)) return null;
        await this.saveChip(config, selected.label);
        return true;
    }
}
module.exports = { SamplingConfiguration, reasonAction };
