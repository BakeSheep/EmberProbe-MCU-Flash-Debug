"use strict";
const semver = require("semver");
const { SYSTEM_CLOCK } = require("../samplingClock");

const EXTENSION_ID = "BakeSheep.emberprobe";
const OPEN_UPDATE_COMMAND = "mcu-vscode.viewExtensionUpdate";
const NOTICE_ID = "extension-update";
const CACHE_KEY = "emberprobe.marketplaceRelease";
const HOUR = 3600000;
const CHECK_INTERVAL = 6 * HOUR;
const GALLERY = "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery";

function stable(version) {
    return typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) && !!semver.valid(version);
}

function latestRelease(data, platform, editor) {
    const extension = data?.results?.[0]?.extensions?.find(
        (item) =>
            `${item?.publisher?.publisherName}.${item?.extensionName}`.toLowerCase() === EXTENSION_ID.toLowerCase()
    );
    if (!Array.isArray(extension?.versions)) throw new Error("Missing Marketplace versions");
    let latest = "";
    for (const entry of extension.versions) {
        if (!stable(entry?.version) || !Array.isArray(entry.properties)) continue;
        if (entry.targetPlatform && !["universal", platform].includes(entry.targetPlatform)) continue;
        // Marketplace prereleases can have ordinary numeric version numbers.
        const property = (name) =>
            entry.properties.find((p) => p?.key === "Microsoft.VisualStudio.Code." + name)?.value;
        if (String(property("PreRelease")).toLowerCase() === "true") continue;
        const engine = property("Engine");
        if (!engine || !semver.satisfies(editor, engine, { includePrerelease: true })) continue;
        if (!latest || semver.gt(entry.version, latest)) latest = entry.version;
    }
    return latest;
}

async function queryGallery(signal, request = fetch) {
    const response = await request(GALLERY, {
        method: "POST",
        redirect: "error",
        signal,
        headers: { Accept: "application/json;api-version=7.2-preview.1", "Content-Type": "application/json" },
        body: JSON.stringify({
            filters: [{ criteria: [{ filterType: 7, value: EXTENSION_ID }], pageNumber: 1, pageSize: 1 }],
            assetTypes: [],
            // IncludeVersionProperties | IncludeLatestPrereleaseAndStableVersionOnly
            flags: 16 | 65536
        })
    });
    if (!response.ok || !response.body) throw new Error("Marketplace query failed");
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 256 * 1024) throw new Error("Marketplace response too large");
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

class ExtensionUpdates {
    constructor({
        vscode,
        context,
        notices,
        clock = SYSTEM_CLOCK,
        query = queryGallery,
        platform = `${process.platform}-${process.arch}`
    }) {
        this.vscode = vscode;
        this.context = context;
        this.notices = notices;
        this.clock = clock;
        this.query = query;
        this.platform = platform;
        this.current = context.extension?.packageJSON?.version;
        this.enabled =
            ["vscode", "vscode-insiders"].includes(vscode.env?.uriScheme) &&
            context.extensionMode === vscode.ExtensionMode?.Production &&
            !!semver.valid(this.current);
        this.nextCheck = 0;
    }

    async open() {
        if (!this.enabled) return;
        try {
            await this.vscode.commands.executeCommand("extension.open", EXTENSION_ID);
        } catch {
            await this.vscode.commands.executeCommand("workbench.extensions.search", "@id:" + EXTENSION_ID);
        }
    }

    stop() {
        if (this.timer != null) this.clock.cancel(this.timer);
        this.timer = null;
        if (this.request) {
            this.clock.cancel(this.request.timeout);
            this.request.controller.abort();
        }
        this.request = null;
    }

    show(version) {
        const notices = this.notices();
        if (!stable(version) || !semver.gt(version, this.current)) {
            notices.clear("global", NOTICE_ID);
            return;
        }
        if (notices.get("global", NOTICE_ID)?.params.version === version) return;
        notices.notify("global", NOTICE_ID, {
            level: "info",
            key: "sb.extensionUpdate",
            params: { version },
            dismissible: false,
            actions: [{ label: { key: "sb.viewUpdate" }, command: OPEN_UPDATE_COMMAND, primary: true }]
        });
    }

    // Only run while the sidebar is visible. Auto-install and automatic checks are separate VS Code preferences.
    async refresh() {
        if (!this.enabled) return;
        if (this.vscode.workspace.getConfiguration("extensions").get("autoCheckUpdates") === false) {
            this.stop();
            this.show("");
            return;
        }
        if (this.request) return;
        if (this.timer != null) this.clock.cancel(this.timer);
        const now = this.clock.now();
        const editor = this.vscode.version;
        const cache = this.context.globalState.get(CACHE_KEY);
        if (
            cache?.platform === this.platform &&
            cache.editor === editor &&
            Number.isFinite(cache.time) &&
            cache.time <= now
        ) {
            this.show(cache.version);
            this.nextCheck = Math.max(this.nextCheck, cache.time + CHECK_INTERVAL);
        }
        if (this.nextCheck <= now) {
            const controller = new AbortController();
            const timeout = this.clock.schedule(() => controller.abort(), 8000);
            this.request = { controller, timeout };
            try {
                const data = await this.query(controller.signal);
                controller.signal.throwIfAborted();
                const version = latestRelease(data, this.platform, editor);
                this.show(version);
                this.nextCheck = now + CHECK_INTERVAL;
                await this.context.globalState.update(CACHE_KEY, {
                    platform: this.platform,
                    editor,
                    time: now,
                    version
                });
            } catch {
                // Offline or unavailable Marketplace: keep the last known release without interrupting the user.
                if (this.request?.controller !== controller) return;
                this.nextCheck = now + HOUR;
            } finally {
                this.clock.cancel(timeout);
            }
            if (this.request?.controller !== controller) return;
            this.request = null;
        }
        this.timer = this.clock.schedule(() => this.refresh().catch(console.error), this.nextCheck - this.clock.now());
    }
}

module.exports = { ExtensionUpdates, OPEN_UPDATE_COMMAND, latestRelease, queryGallery };
