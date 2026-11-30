"use strict";

const path = require("path");
const { loadDeploymentPlan, publicPlan, workspaceFile } = require("./deploymentPlan");
const { boundedFile, invalid } = require("./deploymentImages");
const { runDeployment, snapshotDeployment } = require("./deploymentTransaction");

class DeploymentService {
    constructor(options) {
        this.options = options;
        this.debugSnapshots = new Map();
    }
    get selected() {
        return this.options.state.get("deployment.profile", "");
    }
    async load(profile = this.selected, scope = "application", root = this.options.root()) {
        if (!profile) return null;
        return loadDeploymentPlan(root, profile, scope);
    }
    async plan(params = {}) {
        const plan = await this.load(params.profile || this.selected, params.scope || "application");
        if (!plan) throw invalid("Select a deployment profile first");
        return publicPlan(plan);
    }
    async status() {
        try {
            const file = await workspaceFile(this.options.root(), ".vscode/emberprobe.json");
            const manifest = JSON.parse((await boundedFile(file, 1024 * 1024)).bytes.toString("utf8"));
            const profiles = Array.isArray(manifest.profiles) ? manifest.profiles.map((profile) => profile.id) : [];
            return { profiles, selected: this.selected, ...(this.selected ? { plan: await this.plan() } : {}) };
        } catch (error) {
            if (error.code === "ENOENT" && !this.selected) return { profiles: [], selected: "" };
            return { profiles: [], selected: this.selected, error: error.message };
        }
    }
    async select(profile) {
        if (profile) {
            const plan = await this.load(profile);
            await this.options.bindRuntime?.(plan.runtime.file);
        }
        await this.options.state.update("deployment.profile", profile || undefined);
        await this.publish();
    }
    async publish() {
        this.options.post?.({ type: "deploymentStatus", ...(await this.status()) });
    }
    async uiAction(action) {
        const { vscode, host } = this.options;
        if (action === "select") {
            const status = await this.status();
            const picked = await vscode.window.showQuickPick(
                [{ label: host._t("deployment.legacy"), id: "" }, ...status.profiles.map((id) => ({ label: id, id }))],
                { placeHolder: host._t("deployment.choose") }
            );
            if (picked) await this.select(picked.id);
        } else if (action === "application" || action === "all") {
            const plan = await this.plan({ scope: action });
            const accepted = host._t("deployment.deploy");
            const detail = plan.images
                .map(
                    (image) =>
                        `${image.role}: ${image.file}\nSHA-256 ${image.sha256}\n${image.ranges.map((range) => `${range.address} + ${range.size}`).join(", ")}`
                )
                .join("\n\n");
            if (
                (await vscode.window.showWarningMessage(
                    host._t("deployment.review"),
                    { modal: true, detail },
                    accepted
                )) !== accepted
            )
                return;
            const { runDownload } = require("./flashCommand");
            await runDownload(host, vscode, undefined, { scope: action, deploymentDigest: plan.digest });
        } else if (action === "refresh") await this.publish();
        else if (action === "open") {
            const file = path.join(this.options.root(), ".vscode/emberprobe.json");
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
        } else throw invalid("Unknown deployment action");
    }
    identity(plan, connection, operation = "flash.execute") {
        return {
            ...connection,
            operation,
            openocd: connection.openocd || connection.executable,
            elf: { path: plan.runtime.file, sha256: plan.runtime.sha256 },
            deployment: publicPlan(plan)
        };
    }
    async authorize(params = {}) {
        if (params.elf) throw invalid("Deployment profiles cannot be combined with elf");
        const plan = await this.load(params.profile, params.scope);
        if (!plan) throw invalid("Deployment profile is required");
        const lease = this.options.coordinator.acquire("agentRead");
        try {
            const request = this.options.request(params);
            const connection = await this.options.prepare(request);
            this.options.request(request);
            return this.options.authorization.authorize(
                this.identity(plan, { ...request, ...connection }, params.operation),
                params.confirmationId
            );
        } finally {
            lease.release();
        }
    }
    async execute(params = {}, verifyOnly = false) {
        if (params.elf) throw invalid("Deployment profiles cannot be combined with elf");
        const plan = await this.load(params.profile, params.scope);
        if (!plan) throw invalid("Deployment profile is required");
        const lease = this.options.coordinator.acquire("download");
        try {
            const request = this.options.request(params);
            const connection = { ...request, ...(await this.options.prepare(request)) };
            this.options.request(request);
            const identity = this.identity(plan, connection, verifyOnly ? "flash.verify" : "flash.execute");
            if (
                !params.confirmationId &&
                !this.options.authorization.isFullyAllowed?.(identity) &&
                (verifyOnly || !this.options.authorization.isTrusted?.(identity))
            )
                throw invalid("Flash confirmation is required", "FLASH_CONFIRMATION_REQUIRED");
            if (params.remember !== undefined && typeof params.remember !== "boolean")
                throw invalid("remember must be a boolean");
            const authorization = this.options.authorization.authorize(identity, params.confirmationId, {
                remember: !!params.remember
            });
            if (!authorization.authorized) return authorization;
            if ((await this.load(plan.profile, plan.scope)).digest !== plan.digest)
                throw invalid("Deployment changed during probe preparation", "DEPLOYMENT_CHANGED");
            const result = await runDeployment(plan, connection, { verifyOnly, run: this.options.run });
            const warnings = [];
            try {
                if (authorization.remember) await this.options.authorization.remember(identity);
            } catch (error) {
                warnings.push({ code: "DEPLOYMENT_PERMISSION_SAVE_FAILED", message: error.message });
            }
            try {
                if (!verifyOnly) await this.options.record?.(plan, connection);
            } catch (error) {
                warnings.push({ code: "DEPLOYMENT_RECORD_SAVE_FAILED", message: error.message });
            }
            return { ...result, authorization, ...(warnings.length ? { warnings } : {}) };
        } finally {
            lease.release();
        }
    }
    async prepareDebug(profile, scope, root) {
        const plan = await this.load(profile, scope, root);
        await this.options.bindRuntime?.(plan.runtime.file);
        const snapshot = await snapshotDeployment(plan);
        const key = snapshot.directory;
        this.debugSnapshots.set(key, snapshot);
        return { plan, snapshot, key };
    }
    async releaseDebug(key) {
        const snapshot = this.debugSnapshots.get(key);
        if (!snapshot) return;
        this.debugSnapshots.delete(key);
        await snapshot.dispose();
    }
    async dispose() {
        for (const key of this.debugSnapshots.keys()) await this.releaseDebug(key);
    }
}

module.exports = { DeploymentService };
