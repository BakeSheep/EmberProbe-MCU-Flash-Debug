"use strict";
const { frontendConfiguration } = require("./frontendSettings");

class OpenOcdStatusService {
    constructor(options) {
        this.vscode = options.vscode;
        this.context = options.context;
        this.checker = options.checker;
        this.getLang = options.getLang;
        this.onStatus = options.onStatus;
        this.status = { state: "checking", key: "oc.checking" };
        this.operation = 0;
        this.probes = new Map();
    }

    post(status) {
        this.status = { ...this.status, ...status };
        this.onStatus(this.status);
    }

    suppress() {
        ++this.operation;
        this.status = { state: "hidden", key: "" };
        this.onStatus(this.status);
    }

    reporter(operation) {
        return (status) => {
            if (operation === this.operation) this.post(status);
        };
    }

    probe(target, report) {
        const key = String(target || "openocd");
        const existing = this.probes.get(key);
        if (existing) return existing;
        const pending = Promise.resolve()
            .then(async () => {
                const bundled = await this.checker.probeDefaultOpenOcd?.(target, this.context, report);
                return bundled === undefined ? this.checker.probeOpenOcd(target) : bundled;
            })
            .finally(() => {
                if (this.probes.get(key) === pending) this.probes.delete(key);
            });
        this.probes.set(key, pending);
        return pending;
    }

    async refresh(showChecking = true) {
        return (await this.checkEnvironment(showChecking)).resolvedOpenOcdPath;
    }

    async checkEnvironment(showChecking = true) {
        const operation = ++this.operation;
        const report = this.reporter(operation);
        const configuredPath = String(frontendConfiguration(this.vscode).get("openocdPath", "openocd") || "").trim();
        const target = configuredPath || "openocd";
        if (showChecking) report({ state: "checking", key: "oc.checking" });
        const result = await this.probe(target, report);
        if (operation !== this.operation) return { state: "superseded", configuredPath, resolvedOpenOcdPath: null };
        this.checker.setCache(result);
        let final;
        const resolvedOpenOcdPath = await this.checker.resolveOpenOcdStatus(target, this.context, result, (status) => {
            final = status;
            report(status);
        });
        if (operation !== this.operation) return { state: "superseded", configuredPath, resolvedOpenOcdPath: null };
        return {
            state: final?.state || (resolvedOpenOcdPath ? "ready" : "missing"),
            configuredPath,
            resolvedOpenOcdPath,
            version: result?.version || "",
            bundled: result?.bundled === true,
            ...(final?.message || result?.error ? { message: final?.message || result.error } : {})
        };
    }

    async handleAction(action, beforeSave = () => {}) {
        if (action !== "select") return this.refresh(true);
        const operation = ++this.operation;
        const report = this.reporter(operation);
        const resolved = await this.checker.pickOpenOcdPath(
            this.vscode,
            this.context,
            report,
            this.getLang(),
            beforeSave
        );
        return resolved;
    }

    async resolve(executable, reveal = true) {
        const operation = ++this.operation;
        const report = this.reporter(operation);
        const target = String(executable || "").trim() || "openocd";
        const cached = this.checker.getCachedResult();
        if (
            !this.checker.shouldUseBundledDefault?.(target, this.context) &&
            this.checker.isCompatibleResult(cached) &&
            (cached.requested || cached.path) === target
        ) {
            report({
                state: "ready",
                key: cached.version ? "oc.readyVer" : "oc.ready",
                params: { version: cached.version },
                result: cached
            });
            return cached.path;
        }
        const result = await this.probe(target, report);
        this.checker.setCache(result);
        const resolved = await this.checker.resolveOpenOcdStatus(target, this.context, result, report);
        if (!resolved && reveal && operation === this.operation)
            this.vscode.commands.executeCommand("workbench.view.extension.mcu-vscode-container");
        return resolved;
    }
}

module.exports = { OpenOcdStatusService };
