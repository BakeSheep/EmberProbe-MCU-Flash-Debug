"use strict";

const path = require("path");
const { MemoryAnalysisService } = require("./memoryAnalysisService");
const { SYSTEM_CLOCK } = require("../samplingClock");
const SOURCE_KEY = "memoryAnalysis.sources";

// Own the sidebar lifecycle, while the Agent calls the same analysis service directly.
class MemoryAnalysisController {
    /** @param {any} options `clock` (schedule/cancel) replaces the timer that coalesces linker writes. */
    constructor(options) {
        this.options = options;
        this.clock = options.clock || SYSTEM_CLOCK;
        this.sequence = 0;
        this.watchers = [];
        this.timer = null;
        this.disposed = false;
        this.lastRegions = [];
        this.service = new MemoryAnalysisService({
            elfService: options.elfService,
            fs: options.fs,
            roots: () => (options.vscode.workspace.workspaceFolders || []).map((folder) => folder.uri.fsPath),
            findScripts: async (root) => {
                if (!root) return [];
                const files = await options.vscode.workspace.findFiles(
                    new options.vscode.RelativePattern(root, "**/*.ld"),
                    "{**/node_modules/**,**/.git/**}",
                    200
                );
                return files.map((file) => file.fsPath);
            },
            selection: (elf) => this.selection(elf)
        });
    }

    async refresh() {
        if (this.disposed) return;
        const requestId = ++this.sequence;
        this.service.invalidate();
        this.options.post({ type: "memoryAnalysis", requestId, state: "loading" });
        try {
            const result = await this.service.analyze();
            if (this.disposed || requestId !== this.sequence) return;
            this.lastRegions = Array.isArray(result.regions) ? result.regions : [];
            this.options.post({ type: "memoryAnalysis", requestId, state: "ready", result });
            this.watch(result.source.files);
        } catch (error) {
            if (this.disposed || requestId !== this.sequence) return;
            this.lastRegions = [];
            this.options.post({
                type: "memoryAnalysis",
                requestId,
                state: "error",
                key: error.code === "ELF_NOT_CONFIGURED" ? "memory.selectElf" : "memory.failed",
                message: error.message,
                code: error.code
            });
            this.watch([...this.service.files]);
        }
    }

    watch(files) {
        if (!this.options.vscode.workspace.createFileSystemWatcher) return;
        for (const watcher of this.watchers) watcher.dispose();
        this.watchers = [];
        const changed = () => {
            // Immediately invalidate in-flight requests, then coalesce linker writes.
            this.sequence++;
            this.service.invalidate();
            this.options.elfService.invalidate();
            this.clock.cancel(this.timer);
            this.timer = this.clock.schedule(() => {
                this.timer = null;
                this.refresh();
            }, 300);
        };
        for (const file of new Set(files)) {
            const watcher = this.options.vscode.workspace.createFileSystemWatcher(
                new this.options.vscode.RelativePattern(path.dirname(file), path.basename(file))
            );
            watcher.onDidChange(changed);
            watcher.onDidCreate(changed);
            watcher.onDidDelete(changed);
            this.watchers.push(watcher);
        }
    }

    async selectSource() {
        const snapshot = await this.options.elfService.load();
        const chosen = await this.options.vscode.window.showOpenDialog({
            canSelectMany: false,
            canSelectFiles: true,
            canSelectFolders: false,
            defaultUri: this.options.vscode.Uri.file(path.dirname(snapshot.elf.path)),
            filters: { "Memory layout (.map, .ld)": ["map", "ld"] }
        });
        if (!chosen?.[0]) return;
        await this.saveSource(snapshot.elf.path, chosen[0].fsPath);
    }

    selection(elf) {
        return this.options.context.workspaceState.get(SOURCE_KEY, {})[elf] || {};
    }

    async getSource() {
        const { elf } = await this.options.elfService.load();
        const { mapFile, linkerScript } = this.selection(elf.path);
        return { elf: elf.path, file: mapFile || linkerScript || "" };
    }

    async setSource(params) {
        if (typeof params?.file !== "string" || Object.keys(params).length !== 1)
            throw Object.assign(new Error("Pass file, or an empty string for automatic selection"), {
                code: "INVALID_MEMORY_LAYOUT_PATH"
            });
        const { elf } = await this.options.elfService.load();
        return this.saveSource(elf.path, params.file);
    }

    async saveSource(elf, file) {
        let selection;
        let resolved = "";
        if (file !== "") {
            const extension = path.extname(file).toLowerCase();
            resolved = this.service.filePath(file, elf, extension === ".map" ? ".map" : ".ld");
            if (!this.service.fs.statSync(resolved, { throwIfNoEntry: false })?.isFile())
                throw Object.assign(new Error("Memory layout file does not exist"), { code: "FILE_NOT_FOUND" });
            selection = extension === ".map" ? { mapFile: resolved } : { linkerScript: resolved };
        }
        const state = this.options.context.workspaceState;
        const pending = (this.sourceQueue || Promise.resolve()).then(() => {
            const selections = { ...state.get(SOURCE_KEY, {}) };
            if (selection) selections[elf] = selection;
            else delete selections[elf];
            return state.update(SOURCE_KEY, selections);
        });
        this.sourceQueue = pending.catch(() => {});
        await pending;
        await this.refresh();
        return { elf, file: resolved };
    }

    async resetWorkspace() {
        this.lastRegions = [];
        this.service.invalidate();
        const state = this.options.context?.workspaceState;
        if (state && state.get(SOURCE_KEY) !== undefined) {
            await state.update(SOURCE_KEY, undefined);
        }
    }

    dispose() {
        this.disposed = true;
        this.sequence++;
        this.clock.cancel(this.timer);
        this.service.invalidate();
        for (const watcher of this.watchers) watcher.dispose();
        this.watchers = [];
    }
}

module.exports = { MemoryAnalysisController, SOURCE_KEY };
