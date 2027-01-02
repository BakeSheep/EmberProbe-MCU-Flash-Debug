"use strict";
const { fitPage } = require("./agentPage");

const fs = require("fs");
const path = require("path");
const os = require("os");
const { DeviceIdentityService } = require("./deviceIdentityService");
const { SvdLibraryService } = require("./svdLibraryService");
const { OfficialSvdService, compareVersions } = require("./officialSvdService");
const { SYSTEM_CLOCK } = require("../samplingClock");

function findFiles(root, predicate, limit = 1000, maxEntries = Math.max(5000, limit * 10)) {
    const result = [];
    if (!root || !fs.existsSync(root)) return result;
    const queue = [root];
    const ignored = new Set([".git", "node_modules", "dist", "build", "out"]);
    let visitedEntries = 0;
    while (queue.length && result.length < limit && visitedEntries < maxEntries) {
        const dir = queue.shift();
        let entries = [];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            visitedEntries += 1;
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!ignored.has(entry.name)) queue.push(file);
            } else if (predicate(file)) result.push(file);
            if (result.length >= limit || visitedEntries >= maxEntries) break;
        }
    }
    return result;
}
async function findFilesAsync(root, predicate, limit = 1000, maxEntries = Math.max(5000, limit * 10)) {
    const result = [],
        queue = [root];
    const ignored = new Set([".git", "node_modules", "dist", "build", "out"]);
    let visited = 0;
    for (let index = 0; index < queue.length && result.length < limit && visited < maxEntries; index++) {
        const dir = queue[index];
        const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
            visited++;
            const file = path.join(dir, entry.name);
            if (entry.isDirectory() && !ignored.has(entry.name)) queue.push(file);
            else if (entry.isFile() && predicate(file)) result.push(file);
            if (result.length >= limit || visited >= maxEntries) break;
        }
    }
    return result;
}

function librarySummary(entry) {
    if (!entry) return null;
    return {
        hash: entry.hash,
        path: entry.path,
        device: entry.svd.device,
        vendor: entry.svd.vendor,
        source: entry.metadata?.source || "",
        packageName: entry.metadata?.packageName || "",
        packageVersion: entry.metadata?.packageVersion || ""
    };
}

function sameIdentity(left, right) {
    return (
        left.device === right.device &&
        left.vendor === right.vendor &&
        left.family === right.family &&
        left.exact === right.exact
    );
}

class SvdManager {
    constructor(options) {
        this.vscode = options.vscode;
        this.context = options.context;
        this.cacheKeys = options.cacheKeys;
        this.t = options.t;
        this.getChipInfo = options.getChipInfo || (() => null);
        this.onStatus = options.onStatus || (() => {});
        // Messages go to the host's notice box; without one they fall back to VS Code notifications.
        this.notify =
            options.notify ||
            ((notice) => {
                const text = this.t(notice.key, notice.params);
                if (notice.level === "error") this.vscode.window.showErrorMessage(text);
                else if (notice.level === "warning") this.vscode.window.showWarningMessage(text);
                else this.vscode.window.showInformationMessage(text);
            });
        this.identity = new DeviceIdentityService();
        this.library = new SvdLibraryService({ context: options.context, workerPath: options.workerPath });
        this.official = options.official || new OfficialSvdService();
        this.clock = options.clock || SYSTEM_CLOCK;
        this.fullAccess = options.fullAccess || (() => false);
        this.activeDownload = null;
        this.discoveries = new Map();
        this.disposed = false;
    }

    workspaceForElf() {
        const elf = this.context.workspaceState.get(this.cacheKeys.elfPath);
        if (elf) {
            const folder = this.vscode.workspace.getWorkspaceFolder(this.vscode.Uri.file(elf));
            if (folder) return folder;
        }
        return this.vscode.workspace.workspaceFolders?.length === 1 ? this.vscode.workspace.workspaceFolders[0] : null;
    }

    identityFor(folder) {
        return this.identity.resolve({
            workspacePath: folder?.uri?.fsPath,
            target: this.context.workspaceState.get(this.cacheKeys.mcuCore),
            chipInfo: this.getChipInfo()
        });
    }
    identityForAsync(folder) {
        return this.identity.resolveAsync({
            workspacePath: folder?.uri?.fsPath,
            target: this.context.workspaceState.get(this.cacheKeys.mcuCore),
            chipInfo: this.getChipInfo()
        });
    }

    /** @param {{ stamp?: string, check?: () => Promise<void> }} [options] */
    async importAndBind(file, folder, identity, metadata = {}, options = {}) {
        const { stamp, check } = options;
        const imported = await this.library.importFile(file, metadata, identity?.exact ? identity : null);
        await check?.();
        await this.applyBinding(folder, imported, stamp);
        return imported;
    }

    async applyBinding(folder, entry, stamp) {
        const bound = await this.library.bind(folder.uri, entry?.hash || "", stamp);
        if (!bound || this.library.bindingStamp(folder.uri) !== bound)
            throw Object.assign(new Error("SVD binding changed while selecting a library entry"), {
                code: "SVD_BINDING_CHANGED"
            });
        if (entry) await this.publishBinding(entry);
        else {
            await this.context.workspaceState.update(this.cacheKeys.svdPath, undefined);
            this.onStatus({ state: "idle", key: "svd.notConfigured" });
        }
    }

    async publishBinding(imported) {
        await this.context.workspaceState.update(this.cacheKeys.svdPath, imported.path);
        this.onStatus({
            state: "configured",
            key: "svd.configured",
            path: imported.path,
            device: imported.svd.device,
            hash: imported.hash
        });
    }

    async pathForDebug(folder) {
        try {
            return await this.currentPath(folder);
        } catch (error) {
            console.error("SVD discovery failed:", error.message);
            return "";
        }
    }

    async resolveForFolder(folder) {
        if (!folder || this.disposed) return null;
        let stamp = this.library.bindingStamp(folder.uri);
        const key = folder.uri.toString();
        const hadBinding = !!this.library.bindings()[key];
        const identity = await this.identityForAsync(folder);
        const bound = await this.library.resolveBound(folder.uri, identity.exact ? identity : null, { readOnly: true });
        if (bound) return bound;
        if (hadBinding && !this.disposed) {
            const cleared = await this.library.bind(folder.uri, "", stamp);
            if (cleared) {
                stamp = cleared;
            } else {
                stamp = this.library.bindingStamp(folder.uri);
                if (this.library.bindings()[key])
                    return this.library.resolveBound(folder.uri, identity.exact ? identity : null, { readOnly: true });
            }
        }
        if (this.disposed || this.library.bindingStamp(folder.uri) !== stamp) return null;
        const identityKey = JSON.stringify([identity.device, identity.vendor, identity.family, !!identity.exact]);
        const active = this.discoveries.get(key);
        if (active && active.stamp === stamp && active.identityKey === identityKey) return active.promise;
        const record = { stamp, identityKey, promise: null };
        record.promise = this.discoverForFolder(folder, identity, stamp)
            .then(async (found) => {
                if (
                    !found &&
                    hadBinding &&
                    !this.disposed &&
                    this.library.bindingStamp(folder.uri) === stamp &&
                    this.workspaceForElf()?.uri.toString() === key
                ) {
                    await this.context.workspaceState.update(this.cacheKeys.svdPath, undefined);
                    this.onStatus({ state: "idle", key: "svd.notConfigured" });
                }
                return found;
            })
            .finally(() => {
                if (this.discoveries.get(key) === record) this.discoveries.delete(key);
            });
        this.discoveries.set(key, record);
        return record.promise;
    }

    async discoverForFolder(folder, identity, stamp) {
        const current = () => !this.disposed && this.library.bindingStamp(folder.uri) === stamp;
        const bind = async (entry, source) => {
            if (!current()) return null;
            const now = await this.identityForAsync(folder);
            if (!sameIdentity(now, identity)) return null;
            if (!current()) return null;
            const boundStamp = await this.library.bind(folder.uri, entry.hash, stamp);
            if (!boundStamp || this.library.bindingStamp(folder.uri) !== boundStamp) return null;
            if (!this.disposed && this.workspaceForElf()?.uri.toString() === folder.uri.toString())
                await this.publishBinding(entry);
            return { ...entry, source };
        };
        const compatible = await this.library.findCompatible(identity.exact ? identity : null);
        if (identity.exact && compatible.length === 1) return bind(compatible[0], "global-library");

        const matchingIdentity = identity.exact
            ? identity
            : identity.family
              ? { ...identity, device: identity.family, exact: true }
              : null;
        const selectUnique = async (files, source) => {
            const matches = [];
            for (const file of files) {
                if (!current()) return null;
                try {
                    await this.library.validate(await this.library.read(file), matchingIdentity);
                    matches.push(file);
                    if (matches.length > 1) break;
                } catch {
                    /* incompatible */
                }
            }
            if (matches.length !== 1 || !current()) return null;
            const imported = await this.library.importFile(
                matches[0],
                {
                    source,
                    originalPath: matches[0]
                },
                matchingIdentity?.exact ? matchingIdentity : null
            );
            return bind(imported, source);
        };

        const project = await selectUnique(
            await findFilesAsync(folder.uri.fsPath, (file) => /\.svd$/i.test(file), 250),
            "workspace"
        );
        if (project) return project;

        const roots = String(process.env.CMSIS_PACK_ROOT || "")
            .split(path.delimiter)
            .filter(Boolean);
        for (const root of roots) {
            if (!current()) return null;
            const cmsis = await selectUnique(
                await findFilesAsync(root, (candidate) => /\.svd$/i.test(candidate), 1500),
                "CMSIS_PACK_ROOT"
            );
            if (cmsis) return { ...cmsis, source: "cmsis-pack-root" };
        }
        return null;
    }

    dispose() {
        this.disposed = true;
        this.activeDownload?.abort();
        this.library.dispose();
    }

    async peekBound(folder = this.workspaceForElf()) {
        if (!folder) return null;
        return this.library.resolveBound(folder.uri, null, { readOnly: true });
    }

    async currentPath(folder = this.workspaceForElf()) {
        return (await this.resolveForFolder(folder))?.path || "";
    }

    async selectExisting(folder = this.workspaceForElf()) {
        if (!folder) throw Object.assign(new Error(this.t("msg.openWorkspaceFirst")), { code: "NO_WORKSPACE" });
        const picked = await this.vscode.window.showOpenDialog({
            canSelectMany: false,
            canSelectFiles: true,
            canSelectFolders: false,
            defaultUri: folder.uri,
            filters: { "CMSIS SVD": ["svd"] },
            title: this.t("svd.selectExisting")
        });
        if (!picked?.[0]) return null;
        return this.importAndBind(picked[0].fsPath, folder, await this.identityForAsync(folder), {
            source: "manual",
            originalPath: picked[0].fsPath
        });
    }

    async switchBinding(folder = this.workspaceForElf()) {
        if (!folder) throw Object.assign(new Error(this.t("msg.openWorkspaceFirst")), { code: "NO_WORKSPACE" });
        const stamp = this.library.bindingStamp(folder.uri);
        const identity = await this.identityForAsync(folder);
        const list = await this.library.findCompatible(identity.exact ? identity : null);
        /** @type {any[]} */
        const items = list.map((entry) => ({
            label: entry.metadata?.device || entry.svd.device,
            description: [entry.metadata?.vendor || entry.svd.vendor, entry.metadata?.packageVersion]
                .filter(Boolean)
                .join(" · "),
            detail: entry.path,
            entry
        }));
        items.push(
            { label: this.t("svd.selectAnother"), action: "select" },
            { label: this.t("svd.clearBinding"), action: "clear" }
        );
        const selected = await this.vscode.window.showQuickPick(items, {
            placeHolder: this.t("svd.switchPlaceholder")
        });
        if (!selected) return null;
        if (selected.action === "select") return this.selectExisting(folder);
        if (selected.action === "clear") {
            await this.applyBinding(folder, null, stamp);
            return true;
        }
        const entry = await this.library.resolveEntry(selected.entry.hash, identity.exact ? identity : null);
        await this.assertCurrentIdentity(folder, identity);
        await this.applyBinding(folder, entry, stamp);
        return entry;
    }

    async assertCurrentIdentity(folder, identity) {
        const current = identity && (await this.identityForAsync(folder));
        if (
            this.disposed ||
            this.workspaceForElf()?.uri.toString() !== folder.uri.toString() ||
            (identity && !sameIdentity(identity, current))
        )
            throw Object.assign(new Error("The selected SVD workspace or target changed"), {
                code: "SVD_BINDING_CHANGED"
            });
    }

    async listLibrary(params = {}) {
        const { start = 0, count = 50 } = params;
        if (
            Object.keys(params).some((key) => !["start", "count"].includes(key)) ||
            !Number.isSafeInteger(start) ||
            start < 0 ||
            !Number.isInteger(count) ||
            count < 1 ||
            count > 100
        )
            throw Object.assign(new Error("Invalid SVD library page"), { code: "INVALID_PARAMS" });
        const folder = this.workspaceForElf();
        if (!folder) throw Object.assign(new Error(this.t("msg.openWorkspaceFirst")), { code: "NO_WORKSPACE" });
        const identity = await this.identityForAsync(folder);
        const [entries, binding] = await Promise.all([
            this.library.findCompatible(identity.exact ? identity : null),
            this.peekBound(folder)
        ]);
        entries.sort((a, b) => a.hash.localeCompare(b.hash));
        return fitPage(
            {
                identity,
                binding: librarySummary(binding),
                entries: entries.slice(start, start + count).map(librarySummary),
                total: entries.length,
                ...(start + count < entries.length ? { nextStart: start + count } : {})
            },
            "entries",
            start
        );
    }

    async bindLibrary(params) {
        const hash = params?.hash;
        if (typeof hash !== "string" || Object.keys(params).length !== 1 || (hash && !/^[a-f0-9]{64}$/.test(hash)))
            throw Object.assign(new Error("Pass a library hash or an empty string to clear the binding"), {
                code: "INVALID_SVD_ID"
            });
        const folder = this.workspaceForElf();
        if (!folder) throw Object.assign(new Error(this.t("msg.openWorkspaceFirst")), { code: "NO_WORKSPACE" });
        const stamp = this.library.bindingStamp(folder.uri);
        let entry = null;
        const identity = hash ? await this.identityForAsync(folder) : null;
        if (identity) {
            try {
                entry = await this.library.resolveEntry(hash, identity.exact ? identity : null);
            } catch (error) {
                if (error.code === "ENOENT")
                    throw Object.assign(new Error("SVD library entry was not found"), { code: "SVD_NOT_FOUND" });
                throw error;
            }
        }
        await this.assertCurrentIdentity(folder, identity);
        await this.applyBinding(folder, entry, stamp);
        return { binding: librarySummary(entry) };
    }

    async chooseCandidate(candidates, identity, agentOptions = null) {
        if (!candidates.length) return null;
        const unique = [
            ...new Map(
                candidates.map((item) => [[item.device, item.core, item.svd, item.packageVersion].join("|"), item])
            ).values()
        ];
        if (agentOptions?.device) {
            const needle = String(agentOptions.device).trim().toLowerCase();
            const matched = unique.filter(
                (item) =>
                    String(item.device || "").toLowerCase() === needle ||
                    String(item.svd || "").toLowerCase() === needle
            );
            if (matched.length === 1) return matched[0];
            throw Object.assign(
                new Error(
                    matched.length
                        ? `Multiple SVD candidates match "${agentOptions.device}"`
                        : `No official SVD candidate matches "${agentOptions.device}"`
                ),
                {
                    code: "SVD_CANDIDATE_AMBIGUOUS",
                    retryable: false,
                    details: {
                        requested: agentOptions.device,
                        candidates: unique.map((item) => ({
                            device: item.device,
                            core: item.core,
                            package: `${item.packageVendor}.${item.packageName}@${item.packageVersion}`,
                            svd: item.svd
                        }))
                    }
                }
            );
        }
        if (unique.length === 1 && (identity.exact || agentOptions)) return unique[0];
        if (agentOptions?.nonInteractive) {
            throw Object.assign(new Error("Multiple official SVD candidates match this target; specify device"), {
                code: "SVD_CANDIDATE_AMBIGUOUS",
                retryable: false,
                details: {
                    candidates: unique.map((item) => ({
                        device: item.device,
                        core: item.core,
                        package: `${item.packageVendor}.${item.packageName}@${item.packageVersion}`,
                        svd: item.svd
                    }))
                }
            });
        }
        const selected = await this.vscode.window.showQuickPick(
            unique.map((candidate) => ({
                label: candidate.device,
                description: [
                    candidate.core,
                    `${candidate.packageVendor}.${candidate.packageName}@${candidate.packageVersion}`
                ]
                    .filter(Boolean)
                    .join(" · "),
                detail: candidate.svd,
                candidate
            })),
            { placeHolder: this.t("svd.chooseDevice") }
        );
        return selected?.candidate || null;
    }

    async downloadForAgent(paramsOrContext = {}, maybeContext = undefined) {
        const isContextOnly =
            maybeContext === undefined &&
            paramsOrContext &&
            (typeof paramsOrContext.onAbort === "function" || typeof paramsOrContext.aborted === "boolean");
        const params = isContextOnly ? {} : paramsOrContext || {};
        const context = isContextOnly ? paramsOrContext : maybeContext;
        if (params.device !== undefined && (typeof params.device !== "string" || !params.device.trim()))
            throw Object.assign(new Error("device must be a non-empty string"), { code: "INVALID_PARAMS" });
        if (params.acceptLicense !== undefined && typeof params.acceptLicense !== "boolean")
            throw Object.assign(new Error("acceptLicense must be a boolean"), { code: "INVALID_PARAMS" });
        const agentOptions = {
            nonInteractive: Boolean(
                this.fullAccess() || params.acceptLicense !== undefined || params.device !== undefined
            ),
            ...(params.device ? { device: params.device.trim() } : {}),
            acceptLicense: params.acceptLicense === true
        };
        const result = await this.downloadOfficial(undefined, context, agentOptions);
        return {
            state: result ? "configured" : result === false ? "unavailable" : "cancelled",
            binding: librarySummary(result)
        };
    }

    async downloadOfficial(folder = this.workspaceForElf(), context, agentOptions = null) {
        if (!folder) throw Object.assign(new Error(this.t("msg.openWorkspaceFirst")), { code: "NO_WORKSPACE" });
        if (this.activeDownload)
            throw Object.assign(new Error(this.t("svd.downloadBusy")), { code: "SVD_DOWNLOAD_BUSY" });
        const abort = new AbortController();
        this.activeDownload = abort;
        const detach = context?.onAbort?.(() => abort.abort());
        const stamp = this.library.bindingStamp(folder.uri);
        this.onStatus({ state: "downloading", key: "svd.catalog", percent: null });
        try {
            const assertActive = () => {
                if (abort.signal.aborted || context?.aborted || this.disposed)
                    throw Object.assign(new Error("SVD download cancelled"), { code: "DOWNLOAD_CANCELLED" });
            };
            const identity = await this.identityForAsync(folder);
            assertActive();
            return await this.vscode.window.withProgress(
                {
                    location: this.vscode.ProgressLocation.Notification,
                    title: this.t("svd.downloadTitle"),
                    cancellable: true
                },
                async (progress, token) => {
                    token.onCancellationRequested(() => abort.abort());
                    let lastPercent = 0;
                    let lastStatusPhase = "catalog";
                    let lastStatusPercent = null;
                    let lastStatusAt = 0;
                    let lastCatalogKey = "";
                    const onProgress = (event) => {
                        const percent =
                            event.phase === "catalog" ? null : Number.isFinite(event.percent) ? event.percent : null;
                        const phaseKey =
                            event.phase === "validating"
                                ? "svd.validating"
                                : event.phase === "catalog"
                                  ? event.total
                                      ? "svd.catalogProgress"
                                      : "svd.catalog"
                                  : "svd.downloading";
                        const params =
                            event.phase === "catalog" && event.total
                                ? { current: event.current, total: event.total }
                                : null;
                        // Pack downloads report every TCP chunk; throttle progress frames so WebSocket and UI stay responsive.
                        const now = this.clock.now();
                        const catalogKey =
                            event.phase === "catalog" && event.total ? `${event.current}/${event.total}` : "";
                        const shouldEmitStatus =
                            event.phase !== lastStatusPhase ||
                            (event.phase === "catalog" && catalogKey !== lastCatalogKey) ||
                            (event.phase === "downloading" &&
                                (percent !== null ? percent !== lastStatusPercent : now - lastStatusAt >= 200));
                        if (shouldEmitStatus) {
                            lastStatusPhase = event.phase;
                            lastStatusPercent = percent;
                            lastStatusAt = now;
                            lastCatalogKey = catalogKey;
                            this.onStatus({
                                state: event.phase === "validating" ? "validating" : "downloading",
                                key: phaseKey,
                                params,
                                percent,
                                received: event.received,
                                total: event.total
                            });
                        }
                        if (event.phase === "catalog") {
                            if (shouldEmitStatus) progress.report({ message: this.t(phaseKey, params) });
                        } else if (percent !== null) {
                            if (percent > lastPercent) {
                                progress.report({ increment: percent - lastPercent, message: `${percent}%` });
                                lastPercent = percent;
                            }
                        } else if (event.received && shouldEmitStatus)
                            progress.report({ message: `${Math.round(event.received / 1024)} KiB` });
                    };
                    const candidates = await this.official.discover(identity, { signal: abort.signal, onProgress });
                    assertActive();
                    const candidate = await this.chooseCandidate(candidates, identity, agentOptions);
                    if (!candidate) {
                        if (!candidates.length)
                            this.notify({
                                level: "warning",
                                key: "svd.noOfficial",
                                params: { device: identity.device || identity.family || "?" }
                            });
                        this.onStatus({ state: "idle", key: "svd.notConfigured" });
                        return candidates.length ? null : false;
                    }
                    assertActive();
                    const downloaded = await this.official.download(candidate, {
                        signal: abort.signal,
                        onProgress,
                        onLicense: async (license) => {
                            if (agentOptions?.acceptLicense === true) return true;
                            const names = license.licenses.map((item) => item.spdx || item.title).join(", ");
                            if (agentOptions?.nonInteractive) {
                                throw Object.assign(
                                    new Error(
                                        `Official CMSIS-Pack license acceptance required (${names || "CMSIS-Pack license"})`
                                    ),
                                    {
                                        code: "SVD_LICENSE_REQUIRED",
                                        category: "user_decision",
                                        retryable: false,
                                        details: {
                                            source: license.source,
                                            device: candidate.device,
                                            licenses: license.licenses
                                        }
                                    }
                                );
                            }
                            const accept = await this.vscode.window.showWarningMessage(
                                this.t("svd.acceptLicense", {
                                    source: license.source,
                                    license: names || "CMSIS-Pack license"
                                }),
                                { modal: true },
                                this.t("svd.accept")
                            );
                            return accept === this.t("svd.accept");
                        }
                    });
                    await this.library.validate(downloaded.buffer, identity.exact ? identity : null);
                    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "emberprobe-svd-import-"));
                    const file = path.join(tmp, "device.svd");
                    try {
                        await fs.promises.writeFile(file, downloaded.buffer, { flag: "wx" });
                        const imported = await this.importAndBind(
                            file,
                            folder,
                            identity,
                            {
                                source: "official-cmsis-pack",
                                sourceUrl: downloaded.sourceUrl,
                                vendor: candidate.vendor,
                                device: candidate.device,
                                core: candidate.core,
                                packageVendor: candidate.packageVendor,
                                packageName: candidate.packageName,
                                packageVersion: candidate.packageVersion,
                                license: candidate.license.items.map((item) => item.spdx || item.title).join(", ")
                            },
                            {
                                stamp,
                                check: async () => {
                                    await this.assertCurrentIdentity(folder, identity);
                                    assertActive();
                                }
                            }
                        );
                        this.notify({
                            level: "success",
                            key: "svd.configuredNextDebug",
                            params: { device: imported.svd.device }
                        });
                        return imported;
                    } finally {
                        await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
                    }
                }
            );
        } catch (error) {
            const cancelled = error.code === "DOWNLOAD_CANCELLED";
            this.onStatus({
                state: cancelled ? "idle" : "error",
                key: cancelled ? "svd.cancelled" : "svd.failed",
                message: error.message,
                canRetry: !cancelled
            });
            if (!cancelled) {
                this.notify({ level: "error", key: "svd.failedWith", params: { error: error.message }, error });
                throw error;
            }
            return null;
        } finally {
            detach?.();
            this.activeDownload = null;
        }
    }

    cancel() {
        if (!this.activeDownload) return false;
        this.onStatus({ state: "cancelling", key: "svd.cancelling" });
        this.activeDownload.abort();
        return true;
    }

    async clearWorkspaceBindings() {
        this.cancel();
        this.discoveries.clear();
        const folders = [this.workspaceForElf(), ...(this.vscode.workspace.workspaceFolders || [])];
        const seen = new Set();
        for (const folder of folders) {
            const key = folder?.uri?.toString?.();
            if (!key || seen.has(key)) continue;
            seen.add(key);
            await this.library.bind(folder.uri, "");
        }
        await this.context.workspaceState.update(this.cacheKeys.svdPath, undefined);
        this.onStatus({ state: "idle", key: "svd.notConfigured" });
    }

    async syncStatus(folder = this.workspaceForElf()) {
        if (!folder) {
            this.onStatus({ state: "idle", key: "svd.notConfigured" });
            return;
        }
        const bound = await this.library.resolveBound(folder.uri, null);
        if (!bound) {
            this.onStatus({ state: "idle", key: "svd.notConfigured", identity: await this.identityForAsync(folder) });
            return;
        }
        this.onStatus({
            state: "configured",
            key: "svd.configured",
            path: bound.path,
            device: bound.svd.device,
            hash: bound.hash
        });
        const metadata = bound.metadata;
        if (!metadata?.packageVersion || !metadata?.packageName) return;
        try {
            const candidates = await this.official.discover(await this.identityForAsync(folder), {});
            const latest = candidates
                .filter(
                    (candidate) =>
                        candidate.packageName === metadata.packageName &&
                        candidate.packageVendor === metadata.packageVendor
                )
                .sort((a, b) => compareVersions(b.packageVersion, a.packageVersion))[0];
            if (latest && compareVersions(latest.packageVersion, metadata.packageVersion) > 0) {
                this.onStatus({
                    state: "update",
                    key: "svd.updateAvailable",
                    currentVersion: metadata.packageVersion,
                    version: latest.packageVersion,
                    path: bound.path,
                    device: bound.svd.device
                });
            }
        } catch {
            /* update checks are best-effort and never invalidate a working binding */
        }
    }
}

module.exports = { SvdManager, findFiles, findFilesAsync };
