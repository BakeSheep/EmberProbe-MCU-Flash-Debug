"use strict";

const path = require("path");
const fs = require("fs/promises");
const { leavesDirectory } = require("../fileIdentity");
const { buildPlan, loadProfiles, readLoader } = require("./deploymentPlan");

const CONFIGS = [".vscode/emberprobe.json", "emberprobe.json"];
const IMAGES = "**/*.{elf,ELF,bin,BIN,hex,HEX,stldr,STLDR,stLdr}";
const EXCLUDE = "**/{.git,node_modules,CMakeFiles,.cache,.vscode-test}/**";

const previews = new WeakSet();
const bootName = /(?:^|[\\/_.-])(?:boot(?:loader)?|bl)(?:[\\/_.-]|$)/i;

function activeFolder(host, vscode) {
    if (vscode.workspace.isTrusted !== true) return;
    const folder = host._commandContext().folder;
    if (folder?.uri.scheme === "file") return folder;
}

async function deploymentConfigs(root) {
    const configs = [];
    for (const config of CONFIGS) {
        const stat = await fs.lstat(path.join(root, config)).catch((error) => {
            if (error.code !== "ENOENT") throw error;
            return null;
        });
        if (stat) configs.push(config);
    }
    return configs;
}

// Legacy commands may use a workspace folder different from the ELF's owner.
async function guardImplicitDownload(host, key, ...folders) {
    const roots = new Set(
        folders.filter((folder) => folder?.uri?.scheme === "file").map((folder) => folder.uri.fsPath)
    );
    for (const root of roots) {
        if ((await deploymentConfigs(root)).length) throw Object.assign(new Error(host._t(key)), { i18nKey: key });
    }
}

async function discover(folder, vscode) {
    const root = folder.uri.fsPath;
    const configs = await deploymentConfigs(root);
    const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, IMAGES), EXCLUDE, 129);
    const paths = uris
        .map((uri) => path.relative(root, uri.fsPath))
        .filter((file) => !leavesDirectory(file))
        .sort();
    const loaders = paths.filter((file) => /\.stldr$/i.test(file)).slice(0, 32);
    const files = paths.filter((file) => !/\.stldr$/i.test(file));
    const distinct = new Set(files.map((file) => path.basename(file, path.extname(file)).toLowerCase()));
    return {
        configs,
        files: files.slice(0, 128),
        loaders,
        truncated: paths.length > 128,
        available:
            !!configs.length ||
            loaders.length > 0 ||
            distinct.size > 1 ||
            (files.some((file) => bootName.test(file)) && files.some((file) => !bootName.test(file)))
    };
}

async function deploymentAvailable(host, vscode) {
    const folder = activeFolder(host, vscode);
    if (!folder) return false;
    const result = await discover(folder, vscode);
    return result.available && activeFolder(host, vscode)?.uri.fsPath === folder.uri.fsPath;
}

function profileDescription(profile, file) {
    const loader = profile.externalLoader;
    const app = profile.images.find((image) => image.role === "application");
    return [profile.target, loader?.board, app?.file, loader?.symbols, file].filter(Boolean).join(" · ");
}

function externalImageSummary(plan, t) {
    const app = plan.images.find((image) => image.role === "application");
    return [
        t("deployment.symbols", { item: plan.externalLoader.symbols }),
        "ELF SHA-256 · " + plan.storage.symbolsSha256,
        "BIN SHA-256 · " + app.sha256,
        t("deployment.unverifiedBuild")
    ].join("\n");
}

async function selectImages(window, t, files, truncated) {
    const candidates = files.map((file) => {
        const boot = bootName.test(file);
        const description = boot
            ? t("deployment.bootHint")
            : /\.bin$/i.test(file)
              ? t("deployment.bin", { item: file })
              : t("deployment.embedded");
        return { label: file, description, boot };
    });
    candidates.sort((a, b) => Number(a.boot) - Number(b.boot));
    const chosen = await window.showQuickPick(candidates, {
        title: t("deployment.select"),
        placeHolder: truncated ? t("deployment.limit") : t("deployment.manual"),
        canPickMany: true
    });
    if (!chosen?.length) return;
    if (chosen.length > 32) throw Object.assign(new Error("Too many images"), { i18nKey: "deployment.invalid" });
    const images = [];
    for (const { label: file } of chosen) {
        let address;
        if (/\.bin$/i.test(file)) {
            address = await window.showInputBox({ title: file, prompt: t("deployment.bin", { item: file }) });
            if (address === undefined) return;
        }
        images.push({ id: "image" + (images.length + 1), file, address });
    }
    return { images };
}

const hex = (n) => "0x" + n.toString(16).padStart(8, "0").toUpperCase();
async function displayPlan(window, t, plan, loaderNote) {
    const lines = plan.images.map((image) => {
        const ranges = image.ranges.slice(0, 4).map(([start, end]) => hex(start) + "–" + hex(end - 1));
        if (image.ranges.length > 4) ranges.push("… (+" + (image.ranges.length - 4) + ")");
        const partition = image.partition ? " · " + image.role + " / " + image.partition : "";
        return image.file + partition + "\n" + ranges.join(", ");
    });
    const note = !plan.partitions
        ? t("deployment.unchecked")
        : plan.images.some((image) => image.role === "bootloader")
          ? t("deployment.includes")
          : t("deployment.application");
    await window.showInformationMessage(t("deployment.preview"), {
        modal: true,
        detail: [plan.profile, note, loaderNote, ...lines, "SHA-256 · " + plan.digest, t("deployment.offline")]
            .filter(Boolean)
            .join("\n\n")
    });
}

async function previewDeployment(host, vscode) {
    if (previews.has(host)) return null;
    previews.add(host);
    try {
        return await selectPlan(host, vscode);
    } finally {
        previews.delete(host);
    }
}

async function selectPlan(host, vscode) {
    const folder = activeFolder(host, vscode);
    if (!folder) return null;
    const root = folder.uri.fsPath;
    const current = () => activeFolder(host, vscode)?.uri.fsPath === root;
    const t = host._t.bind(host);
    const { window } = vscode;
    const { configs, files, truncated, loaders } = await discover(folder, vscode);
    if (!current()) return null;
    let profile;
    let includeBootloader = false;
    if (configs.length || loaders.length) {
        const choices = [];
        for (const file of configs) {
            const profiles = await loadProfiles(root, file);
            if (!current()) return null;
            for (const spec of profiles) {
                const description = profileDescription(spec, file);
                choices.push({ label: spec.id, description, detail: t("deployment.application"), profile: spec });
                if (spec.images.some((i) => i.role === "bootloader"))
                    choices.push({
                        label: spec.id,
                        description,
                        detail: t("deployment.includes"),
                        profile: spec,
                        includeBootloader: true
                    });
            }
        }
        if (files.length) choices.push({ label: t("deployment.select"), detail: t("deployment.manual") });
        for (const loader of loaders)
            choices.push({ label: loader, description: t("deployment.inspectLoader"), loader });
        const choice = await window.showQuickPick(choices, {
            title: t("deployment.preview"),
            matchOnDescription: true,
            placeHolder: t("deployment.offline")
        });
        if (!choice || !current()) return null;
        if (choice.loader) {
            const { sha256, info } = await readLoader(root, choice.loader);
            if (!current()) return null;
            await window.showInformationMessage(t("deployment.inspectLoader"), {
                modal: true,
                detail: [
                    choice.loader,
                    hex(info.base) + "–" + hex(info.base + info.size - 1),
                    t("deployment.geometry", { sector: info.sector, page: info.page }),
                    "SHA-256 · " + sha256,
                    t("deployment.candidate")
                ].join("\n")
            });
            return true;
        }
        profile = choice.profile;
        includeBootloader = choice.includeBootloader === true;
    }
    if (!profile && files.length) profile = await selectImages(window, t, files, truncated);
    if (!profile || !current()) return null;
    const plan = await buildPlan(root, profile, includeBootloader);
    if (!current()) return null;
    let loaderNote;
    if (plan.externalLoader) {
        const facet = host._backendRouter?.activeBackend?.()?.facets?.flash;
        const supported = await facet?.checkExternalLoader?.();
        if (!current()) return null;
        const loader = plan.externalLoader;
        loaderNote = [
            loader.file + " · SHA-256 " + loader.sha256,
            loader.board && loader.board + " · " + loader.layout,
            plan.storage && t("deployment.geometry", { sector: plan.storage.sector, page: plan.storage.page }),
            plan.storage && externalImageSummary(plan, t),
            t(supported ? "deployment.loaderYes" : "deployment.loaderNo")
        ]
            .filter(Boolean)
            .join("\n");
    }
    await displayPlan(window, t, plan, loaderNote);
    return true;
}

module.exports = {
    deploymentAvailable,
    previewDeployment,
    deploymentConfigs,
    guardImplicitDownload,
    profileDescription,
    externalImageSummary
};
