"use strict";

const fs = require("fs");
const path = require("path");
const { CACHE_KEYS } = require("../cacheKeys");
const { SYSTEM_CLOCK } = require("../samplingClock");
const {
    CONFIG_FILES,
    DEBUG_STRATEGIES,
    deploymentError,
    loadDeploymentConfig,
    readBoundedFile
} = require("../deployment/schema");
const { readStldrFile, formatSectorSummary, formatSize } = require("../deployment/stldr");
const { MAX_ELF_BYTES } = require("../elfFile");
const { buildDeploymentPlan, inspectProfileStorageUsage, validateRamImage } = require("../deployment/imageStaging");
const { findTrustMatch, promptToTrustLoader, revokeTrustedLoader } = require("../deployment/trustStore");
const { discoverWorkspaceArtifacts, runDeploymentWizard } = require("../deployment/wizard");

const ACTIVE_PROFILE_KEY = "deployment.activeProfileId";
// IDs must start with a letter. Only the empty string explicitly opts out of deployment.
const PENDING_PROFILE = ":pending";
const LAST_PROFILE_BY_MODE_KEY = "deployment.lastProfileByMode";
const LAST_MODE_KEY = "deployment.lastMode";
const DEBUG_STRATEGY_KEY = "deployment.debugStrategyByProfile";
const hex = (n) => "0x" + (n >>> 0).toString(16).padStart(8, "0").toUpperCase();

function formatRange(start, end) {
    return `${hex(start)}–${hex(end - 1)}`;
}

class DeploymentController {
    constructor(host, { vscode, clock = SYSTEM_CLOCK }) {
        this._clock = clock;
        this._imageTimer = null;
        this._imageWatcher = null;
        this._imagePath = "";
        this.host = host;
        this._vscode = vscode;
        this._includeBootloader = false;
        this._sessionApproved = new Set();
        this._loaderCache = new Map();
        this._watchers = [];
        this._disposed = false;
        this._refreshGeneration = 0;
        this._setupWatchers();
    }

    _setupWatchers() {
        const createWatcher = this._vscode?.workspace?.createFileSystemWatcher;
        if (typeof createWatcher !== "function") return;
        for (const glob of ["**/.vscode/emberprobe.json", "**/emberprobe.json"]) {
            try {
                const watcher = createWatcher(glob);
                const onChange = () => {
                    this._sessionApproved.clear();
                    void this.refresh();
                };
                watcher.onDidChange?.(onChange);
                watcher.onDidCreate?.(onChange);
                watcher.onDidDelete?.(onChange);
                this._watchers.push(watcher);
            } catch {
                // Ignore watcher errors in minimal test stubs.
            }
        }
    }

    // The deployment image can differ from the symbol ELF selected in MCU settings.
    _watchApplication(file) {
        if (file === this._imagePath) return;
        this._clock.cancel(this._imageTimer);
        this._imageWatcher?.dispose();
        this._imageWatcher = null;
        this._imagePath = "";
        if (!file || !this._vscode.workspace.createFileSystemWatcher || !this._vscode.RelativePattern) return;
        const changed = (uri) => {
            if (this._disposed || file !== this._imagePath || path.relative(file, uri.fsPath)) return;
            this._clock.cancel(this._imageTimer);
            this._imageTimer = this._clock.schedule(() => {
                this._imageTimer = null;
                this.refresh().catch(console.error);
            }, 300);
        };
        const pattern = new this._vscode.RelativePattern(path.dirname(file), "*");
        const watcher = this._vscode.workspace.createFileSystemWatcher(pattern);
        this._imageWatcher = watcher;
        this._imagePath = file;
        watcher.onDidCreate(changed);
        watcher.onDidChange(changed);
        watcher.onDidDelete(changed);
    }

    dispose() {
        this._disposed = true;
        this._watchApplication("");
        this._sessionApproved.clear();
        for (const watcher of this._watchers) {
            try {
                watcher.dispose?.();
            } catch {
                // Ignore dispose errors.
            }
        }
        this._watchers = [];
    }

    onBackendChanged() {
        this._sessionApproved.clear();
        void this.refresh();
    }

    async clearWorkspaceState() {
        this._includeBootloader = false;
        this._sessionApproved.clear();
        this._loaderCache.clear();
        this._watchApplication("");
        const state = this._stateStorage();
        if (state) {
            for (const key of [ACTIVE_PROFILE_KEY, LAST_PROFILE_BY_MODE_KEY, LAST_MODE_KEY, DEBUG_STRATEGY_KEY]) {
                if (state.get(key) !== undefined) await state.update(key, undefined);
            }
        }
    }

    _activeFolder(resource = undefined) {
        if (this._vscode?.workspace?.isTrusted !== true) return null;
        const folder = this.host._commandContext?.(resource)?.folder;
        return folder?.uri?.scheme === "file" ? folder : null;
    }

    _stateStorage() {
        return this.host._context?.workspaceState;
    }

    _savedActiveProfileId() {
        return this._stateStorage()?.get?.(ACTIVE_PROFILE_KEY);
    }

    async _selectedId(profiles) {
        const saved = this._savedActiveProfileId();
        if (saved !== undefined || !profiles.length) return saved;
        // Pin the implicit first choice so deleting it cannot redirect a later download.
        const id = profiles[0].id;
        await this._stateStorage()?.update?.(ACTIVE_PROFILE_KEY, id);
        return id;
    }

    _savedLastProfileByMode() {
        const raw = this._stateStorage()?.get?.(LAST_PROFILE_BY_MODE_KEY, {});
        return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    }

    _savedLastMode() {
        const raw = this._stateStorage()?.get?.(LAST_MODE_KEY, "");
        return raw === "internal" || raw === "external" ? raw : "";
    }

    _savedDebugStrategies() {
        const raw = this._stateStorage()?.get?.(DEBUG_STRATEGY_KEY, {});
        return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    }

    /** @returns {Promise<{ sha256?: string, info?: any, error?: any }>} */
    async _inspectLoaderCached(root, file, expectedSha) {
        const fullPath = path.resolve(root, file);
        try {
            const stat = fs.statSync(fullPath);
            const key = `${fullPath}|${stat.size}|${stat.mtimeMs}|${expectedSha || ""}`;
            if (this._loaderCache.has(key)) return this._loaderCache.get(key);
            const loaded = await readStldrFile(root, file, expectedSha);
            const summary = { sha256: loaded.sha256, info: loaded.info };
            if (this._loaderCache.size > 32) this._loaderCache.clear();
            this._loaderCache.set(key, summary);
            return summary;
        } catch (error) {
            return { error };
        }
    }

    _knownChipUid(identity = undefined) {
        const service = this.host._chipInfoService;
        const prior = service?.infoConnection;
        const router = this.host._backendRouter;
        if (
            !service?.info?.uid ||
            !prior ||
            service.running ||
            (service.infoBackend && service.infoBackend !== router?.activeBackend?.()) ||
            (service.infoGeneration !== undefined && service.infoGeneration !== router?.currentGeneration?.())
        )
            return "";
        const flashFacet = router?.activeBackend?.()?.facets?.flash;
        if (typeof flashFacet?.knownChipUid === "function") {
            return flashFacet.knownChipUid({ chipInfoService: service, identity }) || "";
        }
        const connection = this.host._probeConnectionService;
        const current = connection?.getConfig?.();
        const selected = identity || connection?.getSuccessfulConnection?.();
        if (
            !selected?.probeSerial ||
            selected.probeSerial !== prior.probeSerial ||
            selected.probe !== prior.probe ||
            (current?.debugger && current.debugger !== prior.probe) ||
            (identity?.script || current?.mcu) !== prior.target ||
            (selected.deviceId && selected.deviceId !== prior.selectionIdentity?.deviceId)
        )
            return "";
        return service.info.uid;
    }

    async _loaderChipUid(profile, facet) {
        if (!this.host._chipInfoService?.info?.uid) return "";
        const selectedUid = this._knownChipUid();
        if (selectedUid || !facet?.prepareDeploymentIdentity) return selectedUid;
        // Automatic mode remembers the chip, not the probe. Match a fresh passive scan.
        try {
            return this._knownChipUid(await facet.prepareDeploymentIdentity({ profile }));
        } catch {
            return "";
        }
    }

    async getState(resource = undefined) {
        const trusted = this._vscode?.workspace?.isTrusted === true;
        const folder = this._activeFolder(resource);
        if (!trusted || !folder) {
            return {
                trustedWorkspace: trusted,
                hasConfig: false,
                configFile: "",
                error: "",
                profiles: [],
                activeProfileId: "",
                activeMode: this._savedLastMode() || "internal",
                storageBars: [],
                includeBootloader: false,
                debugStrategy: "deployThenReset",
                candidateLoaders: 0
            };
        }
        const root = folder.uri.fsPath;
        let loaded = null;
        let error = "";
        try {
            loaded = await loadDeploymentConfig(root);
        } catch (err) {
            error = err.i18nKey ? this.host._t(err.i18nKey, err.i18nParams) : err.message || String(err);
        }

        const discovered =
            !loaded && typeof this._vscode.workspace.findFiles === "function"
                ? await discoverWorkspaceArtifacts(folder, this._vscode).catch(() => ({ loaders: [], images: [] }))
                : { loaders: [], images: [] };

        const rawProfiles = loaded?.profiles || [];
        const savedId = await this._selectedId(rawProfiles);
        const activeProfileId = rawProfiles.some((p) => p.id === savedId) ? savedId : "";
        if (savedId && savedId !== PENDING_PROFILE && !activeProfileId && !error) {
            error = this.host._t("deployment.profileMissing", { item: savedId });
        } else if (savedId === PENDING_PROFILE && rawProfiles.some((p) => p.mode === this._savedLastMode())) {
            error = this.host._t("deployment.profileRequired");
        }

        const strategyOverrides = this._savedDebugStrategies();
        const chipUid = this._knownChipUid();
        const profiles = [];
        let activeRawProfile = null;
        let activeLoaderInfo = null;
        for (const profile of rawProfiles) {
            let loaderName = "";
            let loaderRange = "";
            let loaderTrusted = false;
            let loaderError = "";
            let loaderBoundUid = "";
            let inspectedInfo = null;
            if (profile.externalLoader) {
                const inspected = await this._inspectLoaderCached(
                    root,
                    profile.externalLoader.file,
                    profile.externalLoader.sha256
                );
                if (inspected.error) {
                    loaderError = inspected.error.i18nKey
                        ? this.host._t(inspected.error.i18nKey, inspected.error.i18nParams)
                        : inspected.error.message;
                } else {
                    inspectedInfo = inspected.info;
                    loaderName = inspected.info.name;
                    loaderRange = `${formatRange(inspected.info.base, inspected.info.end)} (${formatSize(inspected.info.size)})`;
                    const trust = findTrustMatch(this._vscode, inspected.info, inspected.sha256, chipUid);
                    loaderTrusted = trust.trusted;
                    loaderBoundUid = trust.boundUid || "";
                }
            }
            if (profile.id === activeProfileId) {
                activeRawProfile = profile;
                activeLoaderInfo = inspectedInfo;
            }
            const debugStrategy = strategyOverrides[profile.id] || profile.debug?.strategy || "deployThenReset";
            profiles.push({
                id: profile.id,
                name: profile.name,
                mode: profile.mode,
                target: profile.target || "",
                configFile: profile.configFile,
                hasBootloader: Boolean(profile.bootloader),
                hasBootloaderFile: Boolean(profile.bootloader?.file),
                bootloaderRange: profile.bootloader
                    ? `${formatRange(profile.bootloader.address, profile.bootloader.end)} (${formatSize(profile.bootloader.size)})`
                    : "",
                appFile: profile.application.file,
                extraImageCount: profile.extraImages.length,
                symbolsFile: profile.application.symbols || "",
                debugStrategy,
                loaderFile: profile.externalLoader?.file || "",
                loaderName,
                loaderRange,
                loaderTrusted,
                loaderBoundUid,
                loaderError,
                loaderSha256Short: profile.externalLoader ? profile.externalLoader.sha256.slice(0, 8) : ""
            });
        }

        const active = profiles.find((p) => p.id === activeProfileId) || null;
        if (!active || !active.hasBootloaderFile) this._includeBootloader = false;
        const linkerRegions = this.host._memoryAnalysisController?.lastRegions || [];
        const storageBars = activeRawProfile
            ? await inspectProfileStorageUsage(
                  root,
                  activeRawProfile,
                  activeLoaderInfo,
                  linkerRegions,
                  this._includeBootloader
              )
            : [];

        return {
            trustedWorkspace: true,
            hasConfig: Boolean(loaded?.files?.length),
            configFile: loaded?.files?.[0] || "",
            error,
            profiles,
            activeProfileId,
            enabled: Boolean(savedId || (error && savedId !== "")),
            activeMode: active?.mode || this._savedLastMode() || (discovered.loaders?.length ? "external" : "internal"),
            storageBars,
            includeBootloader: this._includeBootloader,
            debugStrategy: active?.debugStrategy || "deployThenReset",
            candidateLoaders: discovered.loaders?.length || 0
        };
    }

    async refresh(post = undefined) {
        if (this._disposed) return null;
        const generation = ++this._refreshGeneration;
        const state = await this.getState();
        if (this._disposed || generation !== this._refreshGeneration) return state;
        const active = state.profiles.find((profile) => profile.id === state.activeProfileId);
        const root = active && this._activeFolder()?.uri.fsPath;
        this._watchApplication(root && active.appFile ? path.resolve(root, active.appFile) : "");
        const send = post || ((msg) => this.host._webviewView?.webview?.postMessage?.(msg));
        send({ type: "deploymentState", ...state });
        return state;
    }

    async setActiveProfile(profileId) {
        if (typeof profileId !== "string") throw deploymentError("deployment.invalid");
        this.host._notices?.clear?.("flash", "deployment");
        this._includeBootloader = false;
        await this._stateStorage()?.update?.(ACTIVE_PROFILE_KEY, profileId);
        const state = await this.refresh();
        if (profileId) {
            const folder = this._activeFolder();
            const chosen = state?.profiles?.find((p) => p.id === profileId);
            if (chosen) {
                const byMode = { ...this._savedLastProfileByMode(), [chosen.mode]: chosen.id };
                await this._stateStorage()?.update?.(LAST_PROFILE_BY_MODE_KEY, byMode);
                await this._stateStorage()?.update?.(LAST_MODE_KEY, chosen.mode);
            }
            if (folder && chosen?.symbolsFile && !this._stateStorage()?.get?.(CACHE_KEYS.elfPath)) {
                await this._stateStorage()?.update?.(
                    CACHE_KEYS.elfPath,
                    path.join(folder.uri.fsPath, chosen.symbolsFile)
                );
                await this.host._elfView?.refreshBindings?.();
                await this.host.updateView?.();
            }
        }
        return state;
    }

    async setEnabled(enabled) {
        if (!enabled) return this.setActiveProfile("");
        const state = await this.getState();
        if (this._savedActiveProfileId()) return this.refresh();
        const preferredMode = this._savedLastMode() || state.activeMode || "internal";
        const byMode = this._savedLastProfileByMode();
        if (byMode[preferredMode]) return this.setActiveProfile(byMode[preferredMode]);
        const target = state.profiles.find((p) => p.mode === preferredMode) || state.profiles[0];
        if (target) return this.setActiveProfile(target.id);
        await this._stateStorage()?.update?.(LAST_MODE_KEY, preferredMode);
        return this.setActiveProfile(PENDING_PROFILE);
    }

    async selectMode(mode) {
        if (mode !== "internal" && mode !== "external") return this.refresh();
        await this._stateStorage()?.update?.(LAST_MODE_KEY, mode);
        const state = await this.getState();
        const byMode = this._savedLastProfileByMode();
        const target = state.profiles.find((p) => p.mode === mode && (!byMode[mode] || p.id === byMode[mode]));
        if (target) return this.setActiveProfile(target.id);
        return this.setActiveProfile(PENDING_PROFILE);
    }

    async setIncludeBootloader(enabled) {
        this._includeBootloader = enabled === true;
        return this.refresh();
    }

    async setDebugStrategy(strategy) {
        if (!DEBUG_STRATEGIES.includes(strategy)) return this.refresh();
        const state = await this.getState();
        if (!state.activeProfileId) return state;
        const map = { ...this._savedDebugStrategies(), [state.activeProfileId]: strategy };
        await this._stateStorage()?.update?.(DEBUG_STRATEGY_KEY, map);
        return this.refresh();
    }

    async _resolveActiveRawProfile(resource = undefined) {
        const folder = this._activeFolder(resource);
        if (!folder) return null;
        const root = folder.uri.fsPath;
        const loaded = await loadDeploymentConfig(root);
        const savedId = await this._selectedId(loaded?.profiles || []);
        if (savedId === "" || savedId === undefined) return null;
        if (savedId === PENDING_PROFILE) throw deploymentError("deployment.profileRequired");
        const profile = loaded?.profiles.find((p) => p.id === savedId);
        if (!profile) throw deploymentError("deployment.profileMissing", savedId);
        return { root, folder, configFile: profile.configFile, profile };
    }

    async openConfig() {
        const folder = this._activeFolder();
        if (!folder) return false;
        const root = folder.uri.fsPath;
        let target = CONFIG_FILES.map((file) => path.join(root, file)).find((full) => fs.existsSync(full));
        if (!target) {
            const wizardResult = await this.runWizard();
            if (!wizardResult?.fullPath) return null;
            target = wizardResult.fullPath;
        }
        if (this._vscode.workspace.openTextDocument && this._vscode.window.showTextDocument) {
            const doc = await this._vscode.workspace.openTextDocument(this._vscode.Uri.file(target));
            await this._vscode.window.showTextDocument(doc);
        }
        return true;
    }

    /**
     * @param {{ initialMode?: string }} [options]
     * @returns {Promise<{ configFile?: string, fullPath?: string, profile?: Record<string, any>, inspected?: any } | null>}
     */
    async runWizard(options = {}) {
        const result = await runDeploymentWizard(this.host, this._vscode, options);
        if (result?.profile?.id) {
            await this._stateStorage()?.update?.(ACTIVE_PROFILE_KEY, result.profile.id);
            this._includeBootloader = false;
            await this.refresh();
        }
        return result;
    }

    async pickProfile() {
        const t = this.host._t.bind(this.host);
        const state = await this.getState();
        /** @type {any[]} */
        const items = [
            {
                label: t("deployment.uiSingleElfOption"),
                description: !state.activeProfileId ? t("deployment.uiCurrentTag") : "",
                kindType: "profile",
                profileId: ""
            }
        ];
        for (const p of state.profiles || []) {
            const modeLabel = t(p.mode === "external" ? "deployment.modeExternal" : "deployment.modeInternal");
            const detail = [p.appFile, p.loaderRange || p.bootloaderRange].filter(Boolean).join(" · ");
            items.push({
                label: p.name,
                description:
                    p.id === state.activeProfileId ? `${modeLabel} · ${t("deployment.uiCurrentTag")}` : modeLabel,
                detail,
                kindType: "profile",
                profileId: p.id
            });
        }
        items.push(
            {
                label: t("deployment.uiSetupInternal"),
                detail: t("deployment.uiSetupInternalDesc"),
                kindType: "wizardInternal"
            },
            {
                label: t("deployment.uiSetupExternal"),
                detail: t("deployment.uiSetupExternalDesc"),
                kindType: "wizardExternal"
            }
        );
        if (state.hasConfig) {
            items.push({ label: t("deployment.uiEditConfig"), kindType: "openConfig" });
        }
        const pick = await this._vscode.window?.showQuickPick?.(items, {
            title: t("deployment.uiProfileRow"),
            placeHolder: t("deployment.uiPickProfileHint")
        });
        if (!pick) return null;
        if (pick.kindType === "profile") return this.setActiveProfile(pick.profileId);
        if (pick.kindType === "wizardInternal") return this.runWizard({ initialMode: "internal" });
        if (pick.kindType === "wizardExternal") return this.runWizard({ initialMode: "external" });
        if (pick.kindType === "openConfig") return this.openConfig();
        return null;
    }

    async pickDebugStrategy() {
        const t = this.host._t.bind(this.host);
        const state = await this.getState();
        if (!state.activeProfileId) return null;
        const items = [
            {
                strategy: "deployThenReset",
                label: t("deployment.uiStrategyDeploy"),
                detail: t("deployment.uiStrategyDeployDesc")
            },
            {
                strategy: "ramDirectLoad",
                label: t("deployment.uiStrategyRam"),
                detail: t("deployment.uiStrategyRamDesc")
            },
            {
                strategy: "noDownload",
                label: t("deployment.uiStrategyNoDownload"),
                detail: t("deployment.uiStrategyNoDownloadDesc")
            }
        ].map((item) => ({
            ...item,
            description: state.debugStrategy === item.strategy ? t("deployment.uiCurrentTag") : ""
        }));
        const pick = await this._vscode.window?.showQuickPick?.(items, {
            title: t("deployment.uiDebugStrategy"),
            placeHolder: t("deployment.uiPickDebugHint")
        });
        if (!pick) return null;
        return this.setDebugStrategy(pick.strategy);
    }

    async trustActiveLoader() {
        const active = await this._resolveActiveRawProfile();
        if (!active?.profile?.externalLoader) return null;
        const { file, sha256 } = active.profile.externalLoader;
        const loader = await readStldrFile(active.root, file, sha256);
        const entry = await promptToTrustLoader(this._vscode, this.host._t.bind(this.host), {
            file: loader.file,
            sha256: loader.sha256,
            info: loader.info,
            chipUid: await this._loaderChipUid(
                active.profile,
                this.host._backendRouter?.activeBackend?.()?.facets?.flash
            )
        });
        await this.refresh();
        return entry;
    }

    async revokeActiveLoaderTrust() {
        const active = await this._resolveActiveRawProfile();
        if (!active?.profile?.externalLoader) return false;
        const revoked = await revokeTrustedLoader(this._vscode, active.profile.externalLoader.sha256);
        this._sessionApproved.clear();
        await this.refresh();
        return revoked;
    }

    async syncMcuConfig() {
        const active = await this._resolveActiveRawProfile();
        if (!active) return false;
        const { root, profile } = active;
        const symRel =
            profile.application.symbols || (profile.application.format === "elf" ? profile.application.file : "");
        if (symRel && this._stateStorage()?.update) {
            await this._stateStorage().update(CACHE_KEYS.elfPath, path.join(root, symRel));
            await this.host._elfView?.refreshBindings?.();
            await this.host.updateView?.();
        }
        await this.refresh();
        return true;
    }

    async offlineProfiles() {
        if (this._vscode.workspace.isTrusted !== true) throw deploymentError("deployment.trust");
        const folder = this._activeFolder();
        if (!folder) throw deploymentError("deployment.profileRequired");
        const config = await loadDeploymentConfig(folder.uri.fsPath);
        const profiles = (config?.profiles || []).map(({ id, mode }) => ({ id, mode }));
        return { profiles, selected: this._savedActiveProfileId() ?? profiles[0]?.id ?? null };
    }

    // Bridge previews never pin a selection, toggle the one-shot switch, touch a probe or grant loader trust.
    /** @param {{profile?:string,scope?:string}} [params] */
    async offlinePlan(params = {}) {
        if (
            !params ||
            typeof params !== "object" ||
            Array.isArray(params) ||
            Object.keys(params).some((key) => !["profile", "scope"].includes(key)) ||
            (params.profile !== undefined &&
                (typeof params.profile !== "string" || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(params.profile))) ||
            (params.scope !== undefined && !["application", "all"].includes(params.scope))
        )
            throw deploymentError("deployment.invalid");
        if (this._vscode.workspace.isTrusted !== true) throw deploymentError("deployment.trust");
        const folder = this._activeFolder();
        if (!folder) throw deploymentError("deployment.profileRequired");
        const root = folder.uri.fsPath;
        const config = await loadDeploymentConfig(root);
        const id = params.profile ?? this._savedActiveProfileId() ?? config?.profiles[0]?.id;
        if (!id || id === PENDING_PROFILE) throw deploymentError("deployment.profileRequired");
        const profile = config?.profiles.find((p) => p.id === id);
        if (!profile) throw deploymentError("deployment.profileMissing", id);
        const scope = params.scope || "application";
        const plan = await buildDeploymentPlan(root, profile, { includeBootloader: scope === "all" });
        const {
            digest,
            protectedBoot,
            includeBootloader,
            internalRanges,
            externalEraseRanges,
            internalBytes,
            externalBytes,
            totalBytes,
            buildDrift,
            loader,
            symbols
        } = plan;
        return {
            offline: true,
            profile: profile.id,
            mode: profile.mode,
            target: profile.target || "",
            scope,
            digest,
            protectedBoot,
            includeBootloader,
            internalRanges,
            externalEraseRanges,
            internalBytes,
            externalBytes,
            totalBytes,
            buildDrift,
            rangeEndExclusive: true,
            images: plan.images.map(({ id, role, file, format, storage, ranges, bytes, sha256 }) => ({
                id,
                role,
                file,
                format,
                storage,
                ranges,
                bytes,
                sha256
            })),
            symbols: symbols && { file: symbols.file, sha256: symbols.sha256 },
            loader: loader && {
                file: loader.file,
                sha256: loader.sha256,
                base: loader.info.base,
                size: loader.info.size
            }
        };
    }

    async previewActivePlan() {
        const active = await this._resolveActiveRawProfile();
        if (!active) return this.runWizard();
        const t = this.host._t.bind(this.host);
        const includeBootloader = this._includeBootloader && Boolean(active.profile.bootloader?.file);
        const plan = await buildDeploymentPlan(active.root, active.profile, { includeBootloader });
        const lines = this._formatPlanSummaryLines(plan, null, t);
        const copyAction = t("deployment.copySummary");
        const choice = await this._vscode.window.showInformationMessage(
            t("deployment.preview"),
            { modal: true, detail: lines.join("\n") },
            copyAction
        );
        if (choice === copyAction && this._vscode.env?.clipboard?.writeText) {
            await this._vscode.env.clipboard.writeText(lines.join("\n"));
        }
        return plan;
    }

    _formatPlanSummaryLines(plan, identity, t) {
        const lines = [
            `${plan.profile.name} (${plan.profile.id}) · ${t(plan.profile.mode === "external" ? "deployment.modeExternal" : "deployment.modeInternal")}`
        ];
        if (identity) {
            const targetText = [identity.target, identity.script, identity.probe, identity.probeSerial]
                .filter(Boolean)
                .join(" · ");
            if (targetText) lines.push(targetText);
        }
        if (plan.loader) {
            const { info, file, sha256 } = plan.loader;
            lines.push(`${t("deployment.loaderLabel")} · ${file} (${info.name}, ${formatRange(info.base, info.end)})`);
            lines.push(
                `${t("deployment.geometry", { sectors: formatSectorSummary(info), page: info.pageSize })} · SHA-256 ${sha256.slice(0, 12)}…`
            );
        }
        if (plan.protectedBoot) {
            lines.push(
                `${t("deployment.protectedLabel")} · ${formatRange(plan.protectedBoot[0], plan.protectedBoot[1])}`
            );
        }
        for (const image of plan.images) {
            const ranges = image.ranges
                .slice(0, 4)
                .map(([a, b]) => formatRange(a, b))
                .join(", ");
            lines.push(`${image.role} · ${image.file} (${formatSize(image.bytes)}) · ${ranges}`);
        }
        if (plan.externalEraseRanges.length) {
            lines.push(
                `${t("deployment.eraseSummary")} · ${plan.externalEraseRanges.map(([a, b]) => formatRange(a, b)).join(", ")}`
            );
        }
        if (plan.symbols) {
            lines.push(
                `${t("deployment.symbols", { item: plan.symbols.file })} · ${plan.symbols.sha256.slice(0, 12)}…`
            );
        }
        if (plan.buildDrift) {
            lines.push(t("deployment.buildDriftWarning", { seconds: plan.buildDrift.deltaSec }));
        }
        lines.push(`Plan SHA-256 · ${plan.digest.slice(0, 16)}…`);
        return lines;
    }

    // Cheap static preflight BEFORE pre-flash CMake build, so invalid configs or untrusted loaders fail fast.
    /** @returns {Promise<{ cancelled?: boolean, root?: string, configFile?: string, profileId?: string, includeBootloader?: boolean } | null>} */
    async preflightForFlash(facet, resource = undefined) {
        const folder = this.host._commandContext?.(resource)?.folder;
        if (!this._vscode?.workspace?.workspaceFolders?.length || folder?.uri?.scheme !== "file") {
            if (this._savedActiveProfileId()) throw deploymentError("deployment.profileRequired");
            return null;
        }
        if (this._vscode.workspace.isTrusted !== true) {
            const configs = await loadDeploymentConfig(folder.uri.fsPath).catch(() => null);
            if (configs?.profiles?.length || this._savedActiveProfileId()) throw deploymentError("deployment.trust");
            return null;
        }
        const active = await this._resolveActiveRawProfile(resource);
        if (!active) return null;
        const { root, profile, configFile } = active;
        const includeBootloader = this._includeBootloader && Boolean(profile.bootloader?.file);

        const feature = profile.mode === "external" ? "externalFlash" : "flashDeployment";
        if (typeof this.host._backendRouter?.assertAvailable === "function") {
            this.host._backendRouter.assertAvailable(feature);
        }

        if (profile.mode === "external") {
            if (!facet?.supportsExternalDeployment) {
                throw deploymentError("deployment.externalBackend");
            }
            const loader = await readStldrFile(root, profile.externalLoader.file, profile.externalLoader.sha256);
            const chipUid = await this._loaderChipUid(profile, facet);
            let trust = findTrustMatch(this._vscode, loader.info, loader.sha256, chipUid);
            if (!trust.trusted) {
                const entry = await promptToTrustLoader(this._vscode, this.host._t.bind(this.host), {
                    file: loader.file,
                    sha256: loader.sha256,
                    info: loader.info,
                    chipUid
                });
                if (!entry) return { cancelled: true };
                trust = findTrustMatch(this._vscode, loader.info, loader.sha256, chipUid);
                await this.refresh();
            }
            if (!trust.trusted) throw deploymentError("deployment.loaderTrust");
        } else if (!facet?.prepareDeploymentIdentity) {
            throw deploymentError("deployment.backend");
        }

        return { root, configFile, profileId: profile.id, includeBootloader };
    }

    // Runs AFTER optional pre-flash build: rebuilds exact plan, binds identity, runs tiered confirmation.
    /**
     * @param {any} preflight
     * @param {any} facet
     * @param {{ skipConfirmIfSessionApproved?: boolean }} [options]
     */
    async prepareFlashDeployment(preflight, facet, { skipConfirmIfSessionApproved = true } = {}) {
        if (!preflight || preflight.cancelled) return null;
        const { root, profileId, includeBootloader } = preflight;
        const savedProfile = this._savedActiveProfileId();
        if (savedProfile !== profileId) throw deploymentError("deployment.changed");
        const loaded = await loadDeploymentConfig(root);
        const profile = loaded?.profiles?.find((p) => p.id === profileId);
        if (!profile) throw deploymentError("deployment.changed");

        const plan = await buildDeploymentPlan(root, profile, { includeBootloader });
        const identity = await facet.prepareDeploymentIdentity(plan);

        let expectedUid = null;
        if (plan.loader) {
            const trust = findTrustMatch(
                this._vscode,
                plan.loader.info,
                plan.loader.sha256,
                this._knownChipUid(identity)
            );
            if (!trust.trusted) throw deploymentError("deployment.loaderTrust");
            expectedUid = trust.boundUid || null;
        }

        const sessionKey = JSON.stringify({
            root,
            profile,
            identity,
            digest: plan.digest,
            eraseRanges: plan.externalEraseRanges,
            expectedUid
        });

        const t = this.host._t.bind(this.host);
        const needsModal =
            includeBootloader ||
            Boolean(plan.buildDrift) ||
            !skipConfirmIfSessionApproved ||
            !this._sessionApproved.has(sessionKey);

        let approve = false;
        if (needsModal) {
            const action = t(
                includeBootloader
                    ? "deployment.full"
                    : profile.extraImages.length
                      ? "deployment.updateExtras"
                      : "deployment.update"
            );
            const sessionAction = !includeBootloader ? t("deployment.approveSessionBtn") : null;
            const warningKey = includeBootloader
                ? "deployment.fullWarning"
                : plan.loader
                  ? "deployment.loaderWarning"
                  : "deployment.appWarning";
            const detail = this._formatPlanSummaryLines(plan, identity, t).join("\n");
            const buttons = sessionAction ? [action, sessionAction] : [action];
            const picked = await this._vscode.window.showWarningMessage(
                t(warningKey),
                { modal: true, detail },
                ...buttons
            );
            if (!picked || (picked !== action && picked !== sessionAction)) return null;
            approve = picked === sessionAction;
            // Re-verify files did not mutate while confirmation modal was open.
            const recheck = await loadDeploymentConfig(root);
            const refreshedProfile = recheck?.profiles?.find((p) => p.id === profileId);
            if (!refreshedProfile) throw deploymentError("deployment.changed");
            const refreshedPlan = await buildDeploymentPlan(root, refreshedProfile, { includeBootloader });
            if (refreshedPlan.digest !== plan.digest || JSON.stringify(profile) !== JSON.stringify(refreshedProfile))
                throw deploymentError("deployment.changed");
            const confirmed = await facet.prepareDeploymentIdentity(refreshedPlan);
            if (JSON.stringify(confirmed) !== JSON.stringify(identity)) throw deploymentError("deployment.changed");
        }

        const assertCurrent = () => {
            if (this._savedActiveProfileId() !== savedProfile) throw deploymentError("deployment.changed");
            if (plan.loader) {
                const trust = findTrustMatch(
                    this._vscode,
                    plan.loader.info,
                    plan.loader.sha256,
                    this._knownChipUid(identity)
                );
                if (!trust.trusted || trust.boundUid !== expectedUid) throw deploymentError("deployment.loaderTrust");
            }
            if (this._vscode.workspace.isTrusted !== true) throw deploymentError("deployment.changed");
            if (this.host._commandContext?.()?.folder?.uri?.fsPath !== root)
                throw deploymentError("deployment.changed");
            if (this.host._shutdownPromise) throw deploymentError("deployment.changed");
        };

        assertCurrent();
        return {
            plan,
            identity,
            expectedUid,
            includeBootloader,
            displayName: `${profile.name} (${plan.images.map((i) => path.basename(i.file)).join(" + ")})`,
            expectedBytes: plan.internalBytes,
            stage: plan.stage,
            assertCurrent,
            onSuccess: async () => {
                if (approve && !this._disposed) {
                    if (this._sessionApproved.size >= 32) this._sessionApproved.clear();
                    this._sessionApproved.add(sessionKey);
                }
                if (includeBootloader) {
                    this._includeBootloader = false;
                    await this.refresh();
                }
            }
        };
    }

    async runtimeCheck(folder, deployment, request) {
        if (!folder || folder.uri?.scheme !== "file" || this._vscode.workspace.isTrusted !== true) return null;
        const root = folder.uri.fsPath;
        let profile = deployment?.profile;
        if (!profile && request === "attach") {
            // Attaching must never select a profile, run the deployment or require its files to be valid.
            const config = await loadDeploymentConfig(root).catch(() => null);
            const selected = this._savedActiveProfileId() ?? config?.profiles[0]?.id;
            profile = config?.profiles.find((item) => item.id === selected);
        }
        if (!profile) return null;
        if (!profile.externalLoader) return {};
        const loader = await readStldrFile(root, profile.externalLoader.file, profile.externalLoader.sha256).catch(
            () => null
        );
        return loader ? { external: { base: loader.info.base, end: loader.info.end } } : {};
    }

    async resolveDebugLaunch(configuration, folder) {
        if (!folder || folder.uri?.scheme !== "file") return null;
        if (configuration?.loadFiles !== undefined) return null;
        if (this._vscode?.workspace?.isTrusted !== true) return null;
        const active = await this._resolveActiveRawProfile(folder.uri);
        if (!active) return null;
        const { root, profile } = active;
        const overrides = this._savedDebugStrategies();
        const strategy = overrides[profile.id] || profile.debug?.strategy || "deployThenReset";
        const symRel =
            profile.application.symbols || (profile.application.format === "elf" ? profile.application.file : "");
        const symbolsElf = symRel ? path.join(root, symRel) : "";
        let ramImage;
        if (strategy === "ramDirectLoad") {
            if (!symRel) throw deploymentError("deployment.debugNeedsSymbols");
            const { bytes } = await readBoundedFile(root, symRel, MAX_ELF_BYTES);
            ramImage = validateRamImage(bytes, profile.debug?.ramVectorAddress, profile.bootloader);
        }
        return {
            root,
            profile,
            strategy,
            symbolsElf,
            ramImage
        };
    }
}

module.exports = {
    DeploymentController,
    ACTIVE_PROFILE_KEY,
    DEBUG_STRATEGY_KEY
};
