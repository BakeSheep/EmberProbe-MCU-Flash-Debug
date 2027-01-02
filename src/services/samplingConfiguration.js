"use strict";
const { frontendConfiguration, savePreference } = require("./frontendSettings");

const path = require("path");
const { CACHE_KEYS } = require("../cacheKeys");
const { cubeMxChipModels, elfImages, matchingProbeRsChips } = require("../autoDetect");
const { chooseElf } = require("../hardware/targetDetection");
const { cleanWindowsPath } = require("../validation");
const {
    configuredBackend,
    readExplicitSetting,
    configuredNativeHelper,
    NATIVE_LIMITS,
    nativeFlashLimit,
    HARDWARE_FEATURES
} = require("./hardwareBackend");
const { detectConnectedPickerBackends } = require("../backends/router");
const { SYSTEM_CLOCK } = require("../samplingClock");

const AUTO_DETECT_COMMAND = "mcu-vscode.autoDetect";
const reasonAction = {
    "native.chipRequired": "selectChip",
    "backend.flashSwd": "configureTransport",
    "backend.helperAbsolutePath": "configureHelper",
    "backend.helperUnavailable": "installHelper",
    "backend.helperPackageInvalid": "installHelper"
};

class SamplingConfiguration {
    constructor({ host, vscode, clock = SYSTEM_CLOCK }) {
        this.host = host;
        this.vscode = vscode;
        this.clock = clock;
        this.requestedBackend = configuredBackend(
            frontendConfiguration(vscode),
            host?._backendRegistry,
            host?._context?.workspaceState
        );
        this.activeBackend = this.requestedBackend;
        this.generation = 0;
        this._fallbackRegistry = null;
    }
    _registry() {
        if (this.host?._backendRegistry) return this.host._backendRegistry;
        if (!this._fallbackRegistry) {
            const { createDefaultBackendRegistry } = require("../backends");
            this._fallbackRegistry = createDefaultBackendRegistry(this.host || {}, { vscode: this.vscode });
        }
        return this._fallbackRegistry;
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
        this.observeBackend(
            configuredBackend(
                frontendConfiguration(this.vscode),
                this.host?._backendRegistry,
                this.host?._context?.workspaceState
            )
        );
        return this.generation;
    }
    status() {
        const config = frontendConfiguration(this.vscode);
        const requested = configuredBackend(config, this.host?._backendRegistry, this.host?._context?.workspaceState);
        const router = this.host._backendRouter;
        if (router) {
            const status = router.status();
            return {
                ...status,
                chip: config.get("probeRsChip", ""),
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
        const descriptor = this._registry().get(backend);
        const declared =
            !pending && typeof descriptor?.resolveCapabilities === "function"
                ? descriptor.resolveCapabilities({ samplingConfiguration: this })
                : {};
        const capabilities = Object.fromEntries(
            HARDWARE_FEATURES.map((feature) => {
                if (pending) {
                    return [
                        feature,
                        { state: "blocked", backend, reason: "backend.switchPending", action: "stopProbeSession" }
                    ];
                }
                const alias = { chip: "chipInfo", fault: "faultRead" }[feature];
                const entry = declared[feature] || (alias ? declared[alias] : null);
                const reason = entry?.reason || null;
                const action = entry?.action || null;
                const state = entry?.state || "available";
                return [feature, { state, backend, reason, action }];
            })
        );
        return {
            type: "backendStatus",
            backend,
            displayName: descriptor?.displayName || backend,
            autoDetectDescriptionKey: descriptor?.autoDetectDescriptionKey || "",
            usesOpenOcdEnvironment: descriptor?.usesOpenOcdEnvironment === true,
            usesLegacyHealthChannel: descriptor?.usesLegacyHealthChannel === true,
            hideDebuggerRow: descriptor?.hideDebuggerRow === true,
            debugRequiresFlashConfirmation:
                descriptor?.facets?.debug?.capabilities?.requiresFlashConfirmationBeforeLaunch === true,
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
    async _buildBackendPickerOptions({ detect = true, timeoutMs = 800 } = {}) {
        const config = frontendConfiguration(this.vscode);
        const current = configuredBackend(config, this.host?._backendRegistry, this.host?._context?.workspaceState);
        const router = this.host._backendRouter;
        const registry = this.host._backendRegistry;
        const candidates =
            typeof router?.listPickerBackends === "function"
                ? router.listPickerBackends()
                : typeof registry?.listPickerBackends === "function"
                  ? registry.listPickerBackends()
                  : typeof registry?.listByActivationMode === "function"
                    ? registry.listByActivationMode("workspace-selected")
                    : [];
        if (!candidates.length) {
            const fallbackOptions = [
                {
                    id: "openocd",
                    label: this.host._t("backend.recommendedLabel", { name: "OpenOCD" }),
                    value: "openocd"
                },
                {
                    id: "probe-rs",
                    label: "probe-rs",
                    value: "probe-rs"
                }
            ];
            for (const option of fallbackOptions) option.picked = option.value === current;
            return fallbackOptions;
        }

        const connectedExclusive = new Set();
        if (detect) {
            const inventoryService = this.host._connectedProbes?.inventory?.();
            const cachedSystemInventory = inventoryService?.latest?.inventory || null;
            const scanSystemInventory =
                typeof inventoryService?.scan === "function"
                    ? async () => {
                          const scanned = await inventoryService.scan();
                          return scanned?.inventory ?? scanned ?? null;
                      }
                    : null;
            const detectContext = { timeoutMs, cachedSystemInventory, scanSystemInventory };
            const detected =
                typeof router?.detectConnectedBackends === "function"
                    ? await router.detectConnectedBackends(detectContext)
                    : await detectConnectedPickerBackends(candidates, detectContext, { clock: this.clock });
            for (const id of detected || []) connectedExclusive.add(id);
        }

        const hasConnectedExclusive = connectedExclusive.size > 0;
        const entries = candidates.map((backend) => {
            const targetBackendId =
                backend.activationMode === "auto-overlay"
                    ? backend.overlayTargets?.[0] || router?.defaultBackendId || current
                    : backend.id;
            const recommended = hasConnectedExclusive
                ? connectedExclusive.has(backend.id)
                : backend.defaultRecommended === true;
            const displayName = backend.displayName || backend.id;
            const description = backend.descriptionKey ? this.host._t(backend.descriptionKey) : undefined;
            return {
                id: backend.id,
                value: targetBackendId,
                activationMode: backend.activationMode,
                pickerPriority: Number.isFinite(backend.pickerPriority)
                    ? backend.pickerPriority
                    : Number.isFinite(backend.priority)
                      ? backend.priority
                      : 0,
                probeSpecific: backend.probeSpecific === true,
                recommended,
                displayName,
                label: recommended ? this.host._t("backend.recommendedLabel", { name: displayName }) : displayName,
                ...(description ? { description } : {})
            };
        });

        if (!hasConnectedExclusive && !entries.some((entry) => entry.recommended)) {
            const fallback = entries.find((entry) => entry.id === router?.defaultBackendId) || entries[0];
            if (fallback) {
                fallback.recommended = true;
                fallback.label = this.host._t("backend.recommendedLabel", { name: fallback.displayName });
            }
        }

        const activeOverlayForCurrent = entries.find(
            (entry) =>
                entry.activationMode === "auto-overlay" && entry.value === current && connectedExclusive.has(entry.id)
        );
        const pickedId = activeOverlayForCurrent ? activeOverlayForCurrent.id : current;

        entries.sort(
            (a, b) =>
                Number(b.recommended) - Number(a.recommended) ||
                b.pickerPriority - a.pickerPriority ||
                a.id.localeCompare(b.id)
        );

        return entries.map(({ id, value, displayName, label, description, probeSpecific, recommended }) => ({
            id,
            value,
            displayName,
            label,
            ...(description ? { description } : {}),
            probeSpecific,
            recommended,
            picked: id === pickedId
        }));
    }
    _composeBackendPickerItems(options, expanded) {
        const general = options.filter((option) => !option.probeSpecific);
        const specific = options.filter((option) => option.probeSpecific);
        if (!specific.length) return general;
        const groupLabel = this.host._t("backend.specificGroup");
        const toggleItem = {
            id: "__toggleProbeSpecific__",
            toggleProbeSpecific: true,
            label: `${expanded ? "$(chevron-down)" : "$(chevron-right)"} ${groupLabel}`,
            ...(expanded ? {} : { description: specific.map((entry) => entry.label).join(" / ") })
        };
        if (!expanded) return [...general, toggleItem];
        return [
            ...general,
            toggleItem,
            ...specific.map((entry) => ({
                ...entry,
                label: `$(blank) ${entry.label}`
            }))
        ];
    }
    async _pickBackendOption(options) {
        const placeHolder = this.host._t("native.chooseBackend");
        const hasSpecific = options.some((option) => option.probeSpecific);
        if (!hasSpecific) {
            return (
                (await this.vscode.window.showQuickPick(options, {
                    placeHolder,
                    matchOnDescription: true
                })) || null
            );
        }
        if (typeof this.vscode.window?.createQuickPick === "function") {
            return new Promise((resolve) => {
                const qp = this.vscode.window.createQuickPick();
                qp.placeholder = placeHolder;
                qp.matchOnDescription = true;
                let expanded = false;
                let manuallyExpanded = false;
                let settled = false;
                const finish = (choice) => {
                    if (settled) return;
                    settled = true;
                    qp.hide();
                    qp.dispose();
                    resolve(choice || null);
                };
                const syncItems = (focusTarget = "") => {
                    const items = this._composeBackendPickerItems(options, expanded);
                    qp.items = items;
                    if (focusTarget === "firstSpecific") {
                        const target =
                            items.find((item) => item.probeSpecific && item.picked) ||
                            items.find((item) => item.probeSpecific);
                        if (target) qp.activeItems = [target];
                    } else if (focusTarget === "toggle") {
                        const toggle = items.find((item) => item.toggleProbeSpecific);
                        if (toggle) qp.activeItems = [toggle];
                    } else if (focusTarget === "initial") {
                        const pickedGeneral = items.find((item) => !item.toggleProbeSpecific && item.picked);
                        const highlightSpecific = options.some(
                            (option) => option.probeSpecific && (option.picked || option.recommended)
                        );
                        const active =
                            pickedGeneral ||
                            (highlightSpecific ? items.find((item) => item.toggleProbeSpecific) : items[0]);
                        if (active) qp.activeItems = [active];
                    }
                };
                syncItems("initial");
                qp.onDidChangeValue?.((raw) => {
                    const query = String(raw || "")
                        .trim()
                        .toLowerCase();
                    if (!query) {
                        if (expanded && !manuallyExpanded) {
                            expanded = false;
                            syncItems();
                        }
                        return;
                    }
                    const matchesSpecific = options.some(
                        (option) =>
                            option.probeSpecific &&
                            `${option.displayName || ""} ${option.label || ""} ${option.id || ""}`
                                .toLowerCase()
                                .includes(query)
                    );
                    if (matchesSpecific && !expanded) {
                        expanded = true;
                        syncItems();
                    }
                });
                qp.onDidAccept(() => {
                    const active = qp.selectedItems?.[0] || qp.activeItems?.[0];
                    if (!active) return finish(null);
                    if (active.toggleProbeSpecific) {
                        expanded = !expanded;
                        manuallyExpanded = expanded;
                        if (expanded && qp.value) qp.value = "";
                        syncItems(expanded ? "firstSpecific" : "toggle");
                        return;
                    }
                    finish(active);
                });
                qp.onDidHide(() => finish(null));
                qp.show();
            });
        }
        let expanded = false;
        while (true) {
            const items = this._composeBackendPickerItems(options, expanded);
            const selected = await this.vscode.window.showQuickPick(items, {
                placeHolder,
                matchOnDescription: true
            });
            if (!selected) return null;
            if (selected.toggleProbeSpecific) {
                expanded = !expanded;
                continue;
            }
            return selected;
        }
    }
    async selectBackend(preferred) {
        this.host._assertConnectionEditable({ mcu: true });
        const config = frontendConfiguration(this.vscode);
        const generation = this.currentGeneration();
        const options = await this._buildBackendPickerOptions({ detect: !preferred });
        if (!preferred) {
            this.host._assertConnectionEditable({ mcu: true });
            if (generation !== this.currentGeneration()) return null;
        }
        const selected = preferred
            ? options.find((option) => option.id === preferred) || options.find((option) => option.value === preferred)
            : await this._pickBackendOption(options);
        if (!selected) return null;
        this.host._assertConnectionEditable({ mcu: true });
        if (generation !== this.currentGeneration()) return null;
        const fixed = readExplicitSetting(config, "backend");
        if (fixed !== undefined && fixed !== selected.value) {
            throw Object.assign(new Error(this.host._t("backend.explicitSelection")), {
                code: "PROBE_CONFIGURATION_CHANGED",
                i18nKey: "backend.explicitSelection"
            });
        }
        await this.host._context.workspaceState.update(CACHE_KEYS.backend, selected.value);
        // Workspace state updates do not emit VS Code configuration events.
        this.host.connectionConfigurationChanged?.();
        this.currentGeneration();
        if (this.host._backendRouter?.usesOpenOcdEnvironment?.() === false) {
            this.host._openOcdStatusService?.suppress?.();
        } else {
            this.host.refreshOpenOcdStatus?.(false);
        }
        this.host._postPeripheralDebugStatus?.();
        await this.host.updateView();
        return true;
    }
    chipChoiceSettings(config = frontendConfiguration(this.vscode)) {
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
        await savePreference(this.vscode, "probeRsChip", chip);
        this.host.connectionConfigurationChanged?.();
        const registry = this._registry();
        const descriptor = registry.get(configuredBackend(config, registry, this.host?._context?.workspaceState));
        if (descriptor?.settingKeys?.includes("probeRsChip")) this.host._notices?.clear("config", AUTO_DETECT_COMMAND);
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
        const config = frontendConfiguration(this.vscode);
        const settings = this.chipChoiceSettings(config);
        if ((!interactive && settings.chip) || !this.canEditChip(interactive)) return null;
        const workspaceState = this.host._context.workspaceState;
        const ioc = await this.host._cubemxConfiguration.detectIoc({ interactive, preferSelected: true });
        const selectedProject = workspaceState.get(CACHE_KEYS.iocPath, "");
        const models = ioc ? await cubeMxChipModels(ioc).catch(() => []) : [];
        const model = models.length === 1 && models[0].length <= 128 ? models[0] : "";
        if (!this.isCurrentChipChoice(settings)) return null;
        const listTargets = this.host?._backendRouter?.activeBackend?.()?.facets?.discovery?.listTargets;
        const chips = model
            ? await (typeof listTargets === "function"
                  ? listTargets({ cwd: settings.cwd })
                  : this.host._nativeSamplingService.listChips(settings.cwd))
            : [];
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
    async detectElf(interactive, ioc = "", { portable = false } = {}) {
        const workspaceState = this.host._context?.workspaceState;
        if (!workspaceState || typeof this.vscode?.workspace?.findFiles !== "function") return null;
        const currentElf = workspaceState.get(CACHE_KEYS.elfPath);
        if (!interactive && currentElf) return null;
        const config = frontendConfiguration(this.vscode);
        const hasCustomTarget = portable || Boolean(String(config.get("probeRsTargetDescription", "") || "").trim());
        const images = await elfImages(this.vscode);
        const { elf } = chooseElf(images, {
            arch: hasCustomTarget ? "" : "arm",
            projectDir: ioc ? path.dirname(ioc) : ""
        });
        if (!elf) return null;
        const normalized = cleanWindowsPath(elf);
        if (normalized !== currentElf) {
            await workspaceState.update(CACHE_KEYS.elfPath, normalized);
            await this.host._elfView?.refreshBindings?.();
            await this.host.updateView?.();
        }
        return normalized;
    }
    async detectWorkspace(interactive) {
        let chipResult = null;
        let chipError = null;
        try {
            chipResult = await this.detectChip(interactive);
        } catch (error) {
            if (interactive) throw error;
            chipError = error;
        }
        const ioc = this.host._context?.workspaceState?.get(CACHE_KEYS.iocPath, "") || "";
        const elf = await this.detectElf(interactive, ioc).catch(() => null);
        if (chipError) throw chipError;
        return chipResult || (elf ? true : null);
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
        const config = frontendConfiguration(this.vscode);
        const settings = this.chipChoiceSettings(config);
        const listTargets = this.host?._backendRouter?.activeBackend?.()?.facets?.discovery?.listTargets;
        const chips = await (typeof listTargets === "function"
            ? listTargets({ cwd: settings.cwd })
            : this.host._nativeSamplingService.listChips(settings.cwd));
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
async function detectScriptWorkspace(host, vscode, force, detect, listScripts) {
    const generation = host._backendRouter?.currentGeneration?.();
    const stale = () => generation !== host._backendRouter?.currentGeneration?.();
    if (force) host._assertConnectionEditable({ debugger: true, mcu: true });
    const detectedIoc = await host._cubemxConfiguration.detectIoc({ interactive: !!force });
    const currentElf = host._context.workspaceState.get(CACHE_KEYS.elfPath);
    const currentDebugger = host._context.workspaceState.get(CACHE_KEYS.debugger);
    const currentMcu = host._context.workspaceState.get(CACHE_KEYS.mcuCore);
    // Only use scripts the current OpenOCD provides; the selected .ioc/.ioc2 decides the MCU.
    if (stale()) return null;
    const scripts = await listScripts();
    if (stale()) return null;
    const usesDebuggerRow = host._backendRouter?.activeBackend?.()?.hideDebuggerRow !== true;
    const result = await detect(vscode, {
        ioc: detectedIoc,
        mcu: currentMcu || "",
        targets: scripts.targets,
        interfaces: scripts.interfaces,
        ...(usesDebuggerRow && host._probeConnectionService?.detectProbe
            ? { detectProbe: () => host._probeConnectionService.detectProbe() }
            : !usesDebuggerRow
              ? { detectProbe: async () => ({ candidates: [] }) }
              : {})
    });
    // Several probe types connected: picking one in the connected probe list also sets its interface script.
    const pickProbe = usesDebuggerRow && !currentDebugger && result.probeCandidates?.length > 1;
    if (!result.mcu && result.mcuCandidates?.length > 1 && force) {
        result.mcu =
            (await vscode.window.showQuickPick(result.mcuCandidates, {
                placeHolder: host._t("msg.selectDetectedMcu")
            })) || "";
    }
    if (stale()) return null;
    const writeElf = !!result.elf && (force || !currentElf);
    let writeDebugger = usesDebuggerRow && !!result.debugger && (force || !currentDebugger);
    let writeMcu = !!result.mcu && (force || !currentMcu);
    // Confirm the configuration is editable before storing any field, so it is never half written. When
    // auto-detection meets a busy session it silently skips the connection settings instead of reporting a failure
    // of an operation the user did not start.
    if (writeDebugger || writeMcu) {
        try {
            host._assertConnectionEditable({ debugger: true, mcu: true });
        } catch (error) {
            if (force) throw error;
            writeDebugger = writeMcu = false;
        }
    }
    if (writeElf) await host._context.workspaceState.update(CACHE_KEYS.elfPath, cleanWindowsPath(result.elf));
    if (stale()) return null;
    if (writeDebugger) await host._context.workspaceState.update(CACHE_KEYS.debugger, result.debugger);
    if (writeMcu) await host._context.workspaceState.update(CACHE_KEYS.mcuCore, result.mcu);
    if (writeDebugger || writeMcu) host.connectionConfigurationChanged();
    if (writeElf) await host._elfView.refreshBindings();
    await host.updateView();
    if (writeDebugger) await host._connectedProbes.refresh();
    if (pickProbe && force) host._connectedProbes.reveal();
    const found = [
        detectedIoc && host._t("cubemx.ioc") + ": " + path.basename(detectedIoc),
        result.elf && host._t("msg.foundElf", { name: path.basename(result.elf) }),
        result.mcu && host._t("msg.foundMcu", { name: result.mcu }),
        usesDebuggerRow && result.debugger && host._t("msg.foundDebugger", { name: result.debugger })
    ].filter(Boolean);
    if (force) {
        // One box for the whole result: what was found, plus anything the user still has to sort out.
        const problems = [
            result.mcuUnavailable && { key: "msg.autoMcuUnavailable", params: { name: result.mcuUnavailable } },
            !result.elf &&
                result.elfRejected?.length && {
                    key: "msg.autoElfArchMismatch",
                    params: { count: result.elfRejected.length }
                }
        ].filter(Boolean);
        host._notices.notify("config", "mcu-vscode.autoDetect", {
            level: !found.length || problems.length ? "warning" : "success",
            ...(found.length
                ? { key: "msg.autoDoneWith", params: { found: found.join(", ") } }
                : { key: "msg.autoNone" }),
            items: problems
        });
    }
    return result;
}

module.exports = { SamplingConfiguration, reasonAction, detectScriptWorkspace };
