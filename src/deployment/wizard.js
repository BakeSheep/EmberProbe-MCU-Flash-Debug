"use strict";

const fs = require("fs/promises");
const path = require("path");
const { leavesDirectory } = require("../fileIdentity");
const { CACHE_KEYS } = require("../cacheKeys");
const { readBoundedFile, parseAddress, parseConfigJson, findConfigFiles, deploymentError } = require("./schema");
const { readStldrFile, formatSectorSummary, formatSize } = require("./stldr");
const { extractImageSegments, isRamOnlyElf, inferRamVectorAddress } = require("./imageStaging");

const DISCOVERY_GLOB = "**/*.{elf,ELF,bin,BIN,hex,HEX,stldr,STLDR}";
const DISCOVERY_EXCLUDE = "**/{.git,node_modules,CMakeFiles,.cache,.vscode-test,dist}/**";
const BOOT_NAME = /(?:^|[\\/_.-])(?:boot(?:loader)?|bl)(?:[\\/_.-]|$)/i;
const hex = (n) => "0x" + (n >>> 0).toString(16).padStart(8, "0").toUpperCase();
const toPosix = (value) => String(value || "").replace(/\\/g, "/");

async function discoverWorkspaceArtifacts(folder, vscode) {
    if (!folder || vscode.workspace.isTrusted !== true) {
        return { configs: [], images: [], loaders: [] };
    }
    const root = folder.uri.fsPath;
    const configs = await findConfigFiles(root);
    const uris = await vscode.workspace.findFiles(
        new vscode.RelativePattern(folder, DISCOVERY_GLOB),
        DISCOVERY_EXCLUDE,
        129
    );
    const relPaths = uris
        .map((uri) => toPosix(path.relative(root, uri.fsPath)))
        .filter((file) => file && !leavesDirectory(file))
        .sort();
    const loaders = relPaths.filter((file) => /\.stldr$/i.test(file)).slice(0, 32);
    const images = relPaths.filter((file) => !/\.stldr$/i.test(file)).slice(0, 128);
    return { configs, images, loaders };
}

function suggestBootSizeFromApp(appRanges) {
    if (!appRanges.length) return 0x10000;
    const minAddr = Math.min(...appRanges.map(([start]) => start));
    if (minAddr > 0x08000000 && minAddr < 0x08400000) {
        return minAddr - 0x08000000;
    }
    return 0x10000;
}

function rankApplicationCandidates(images) {
    return [...images].sort((a, b) => {
        const aBoot = BOOT_NAME.test(a) ? 1 : 0;
        const bBoot = BOOT_NAME.test(b) ? 1 : 0;
        if (aBoot !== bBoot) return aBoot - bBoot;
        return a.localeCompare(b);
    });
}

function rankBootloaderCandidates(images) {
    return [...images].sort((a, b) => {
        const aBoot = BOOT_NAME.test(a) ? 0 : 1;
        const bBoot = BOOT_NAME.test(b) ? 0 : 1;
        if (aBoot !== bBoot) return aBoot - bBoot;
        return a.localeCompare(b);
    });
}

async function pickBootloaderSize(vscode, t, defaultBytes) {
    const presets = [
        { label: formatSize(defaultBytes), description: hex(defaultBytes), bytes: defaultBytes },
        { label: "16 KiB", description: "0x00004000", bytes: 16 * 1024 },
        { label: "32 KiB", description: "0x00008000", bytes: 32 * 1024 },
        { label: "64 KiB", description: "0x00010000", bytes: 64 * 1024 },
        { label: "128 KiB", description: "0x00020000", bytes: 128 * 1024 },
        { label: "256 KiB", description: "0x00040000", bytes: 256 * 1024 }
    ];
    /** @type {any[]} */
    const unique = [];
    const seen = new Set();
    for (const item of presets) {
        if (seen.has(item.bytes)) continue;
        seen.add(item.bytes);
        unique.push(item);
    }
    unique.push({ label: t("deployment.wizardCustomSize"), custom: true });
    const picked = await vscode.window.showQuickPick(unique, {
        title: t("deployment.wizardBootSize"),
        placeHolder: t("deployment.wizardBootSizeHint")
    });
    if (!picked) return null;
    if (!picked.custom) return picked.bytes;
    const raw = await vscode.window.showInputBox({
        title: t("deployment.wizardBootSize"),
        prompt: t("deployment.wizardBootSizeHint"),
        value: hex(defaultBytes)
    });
    if (raw === undefined) return null;
    return parseAddress(raw);
}

/**
 * @param {string} root
 * @param {Record<string, any>} profile
 */
async function writeProfileToConfig(root, profile) {
    const targetFile = ".vscode/emberprobe.json";
    const fullPath = path.join(root, targetFile);
    let data = { schemaVersion: 1, profiles: [] };
    try {
        const raw = await fs.readFile(fullPath, "utf8");
        parseConfigJson(raw);
        data = JSON.parse(raw);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    const existingIndex = data.profiles.findIndex((item) => item.id === profile.id);
    if (existingIndex >= 0) {
        let suffix = 2;
        while (data.profiles.some((item) => item.id === `${profile.id}-${suffix}`)) suffix++;
        profile.id = `${profile.id}-${suffix}`;
    }
    const serialized = {
        ...data,
        profiles: [...data.profiles, serializeProfile(profile)]
    };
    parseConfigJson(JSON.stringify(serialized));
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, JSON.stringify(serialized, null, 2) + "\n", "utf8");
    return { configFile: targetFile, fullPath, profile };
}

function serializeProfile(profile) {
    /** @type {Record<string, any>} */
    const out = {
        id: profile.id,
        name: profile.name,
        mode: profile.mode
    };
    if (profile.target) out.target = profile.target;
    if (profile.externalLoader) {
        out.externalLoader = {
            file: profile.externalLoader.file,
            sha256: profile.externalLoader.sha256
        };
    }
    if (profile.bootloader) {
        out.bootloader = {
            address: hex(profile.bootloader.address),
            size: hex(profile.bootloader.size),
            ...(profile.bootloader.sha256 ? { sha256: profile.bootloader.sha256 } : {}),
            ...(profile.bootloader.format ? { format: profile.bootloader.format } : {}),
            ...(profile.bootloader.file ? { file: profile.bootloader.file } : {}),
            ...(profile.bootloader.offset ? { offset: profile.bootloader.offset } : {})
        };
    }
    out.application = {
        file: profile.application.file,
        ...(profile.application.format ? { format: profile.application.format } : {}),
        ...(profile.application.address !== undefined ? { address: hex(profile.application.address) } : {}),
        ...(profile.application.offset ? { offset: profile.application.offset } : {}),
        ...(profile.application.maxSize ? { maxSize: hex(profile.application.maxSize) } : {}),
        ...(profile.application.symbols && profile.application.symbols !== profile.application.file
            ? { symbols: profile.application.symbols }
            : {})
    };
    if (profile.extraImages?.length) {
        out.extraImages = profile.extraImages.map((img) => ({
            id: img.id,
            file: img.file,
            ...(img.format ? { format: img.format } : {}),
            ...(img.address !== undefined ? { address: hex(img.address) } : {}),
            ...(img.offset ? { offset: img.offset } : {}),
            storage: img.storage
        }));
    }
    if (profile.debug && Object.keys(profile.debug).length) {
        out.debug = {
            ...(profile.debug.strategy ? { strategy: profile.debug.strategy } : {}),
            ...(profile.debug.ramVectorAddress !== undefined
                ? { ramVectorAddress: hex(profile.debug.ramVectorAddress) }
                : {})
        };
    }
    return out;
}

async function runExternalWizard(root, vscode, t, { images, loaders }, currentTarget) {
    if (!loaders.length) {
        throw deploymentError("deployment.wizardNoLoader");
    }
    const loaderPick =
        loaders.length === 1
            ? { label: loaders[0] }
            : await vscode.window.showQuickPick(
                  loaders.map((file) => ({ label: file })),
                  { title: t("deployment.wizardPickLoader"), placeHolder: t("deployment.wizardPickLoaderHint") }
              );
    if (!loaderPick) return null;
    const loader = await readStldrFile(root, loaderPick.label);

    const appCandidates = rankApplicationCandidates(images);
    if (!appCandidates.length) throw deploymentError("deployment.wizardNoImage");
    const appPick = await vscode.window.showQuickPick(
        appCandidates.map((file) => ({
            label: file,
            description: /\.bin$/i.test(file)
                ? `${hex(loader.info.base)} (${loader.info.name})`
                : BOOT_NAME.test(file)
                  ? t("deployment.bootHint")
                  : ""
        })),
        { title: t("deployment.wizardPickApp"), matchOnDescription: true }
    );
    if (!appPick) return null;

    const appFile = appPick.label;
    const appExt = path.extname(appFile).slice(1).toLowerCase();
    let appAddress;
    if (appExt === "bin") {
        const addrInput = await vscode.window.showInputBox({
            title: t("deployment.wizardAppAddress"),
            prompt: `${loader.info.name} (${hex(loader.info.base)}–${hex(loader.info.end - 1)})`,
            value: hex(loader.info.base)
        });
        if (addrInput === undefined) return null;
        appAddress = parseAddress(addrInput);
    }

    let symbolsFile = appExt === "elf" ? appFile : undefined;
    let ramOnly = false;
    let inferredVector = null;
    if (appExt !== "elf") {
        const elfs = images.filter((file) => /\.elf$/i.test(file));
        const appStem = path.basename(appFile, path.extname(appFile)).toLowerCase();
        elfs.sort((a, b) => {
            const aMatch = path.basename(a, path.extname(a)).toLowerCase() === appStem ? 0 : 1;
            const bMatch = path.basename(b, path.extname(b)).toLowerCase() === appStem ? 0 : 1;
            return aMatch - bMatch || a.localeCompare(b);
        });
        if (elfs.length) {
            const symPick = await vscode.window.showQuickPick(
                [
                    ...elfs.map((file) => ({ label: file, description: t("deployment.wizardSymbolsOption") })),
                    { label: t("deployment.wizardSkip"), skip: true }
                ],
                { title: t("deployment.wizardPickSymbols") }
            );
            if (!symPick) return null;
            if (!symPick.skip) symbolsFile = symPick.label;
        }
    }
    if (symbolsFile) {
        const loadedSym = await readBoundedFile(root, symbolsFile, 64 * 1024 * 1024).catch(() => null);
        if (loadedSym) {
            ramOnly = isRamOnlyElf(loadedSym.bytes);
            inferredVector = inferRamVectorAddress(loadedSym.bytes);
        }
    }

    const bootSize = await pickBootloaderSize(vscode, t, 128 * 1024);
    if (bootSize === null) return null;

    const bootCandidates = rankBootloaderCandidates(images.filter((file) => file !== appFile && file !== symbolsFile));
    let bootFile;
    if (bootCandidates.length) {
        const bootPick = await vscode.window.showQuickPick(
            [
                { label: t("deployment.wizardBootProtectOnly"), skip: true },
                ...bootCandidates.map((file) => ({
                    label: file,
                    description: BOOT_NAME.test(file) ? t("deployment.bootHint") : ""
                }))
            ],
            { title: t("deployment.wizardPickBoot") }
        );
        if (!bootPick) return null;
        if (!bootPick.skip) bootFile = bootPick.label;
    }

    const profile = {
        id: "external-app",
        name: `${loader.info.name} (${formatSize(loader.info.size)})`,
        mode: "external",
        ...(currentTarget ? { target: currentTarget } : {}),
        externalLoader: { file: loader.file, sha256: loader.sha256 },
        bootloader: {
            address: 0x08000000,
            size: bootSize,
            ...(bootFile ? { file: bootFile } : {})
        },
        application: {
            file: appFile,
            ...(appAddress !== undefined ? { address: appAddress } : {}),
            ...(symbolsFile ? { symbols: symbolsFile } : {})
        },
        debug: {
            strategy: "deployThenReset",
            ...(ramOnly && inferredVector !== null ? { ramVectorAddress: inferredVector } : {})
        }
    };
    return writeProfileToConfig(root, profile);
}

async function runInternalWizard(root, vscode, t, { images }, currentTarget) {
    const appCandidates = rankApplicationCandidates(images);
    if (!appCandidates.length) throw deploymentError("deployment.wizardNoImage");
    const appPick = await vscode.window.showQuickPick(
        appCandidates.map((file) => ({
            label: file,
            description: BOOT_NAME.test(file) ? t("deployment.bootHint") : ""
        })),
        { title: t("deployment.wizardPickApp") }
    );
    if (!appPick) return null;
    const appFile = appPick.label;
    const appExt = path.extname(appFile).slice(1).toLowerCase();

    let appAddress;
    let inferredBootSize = 64 * 1024;
    if (appExt === "bin") {
        const addrInput = await vscode.window.showInputBox({
            title: t("deployment.wizardAppAddress"),
            prompt: t("deployment.bin", { item: appFile }),
            value: "0x08010000"
        });
        if (addrInput === undefined) return null;
        appAddress = parseAddress(addrInput);
        inferredBootSize = suggestBootSizeFromApp([[appAddress, appAddress + 1]]);
    } else {
        const loaded = await readBoundedFile(root, appFile, 64 * 1024 * 1024).catch(() => null);
        if (loaded) {
            try {
                const segs = extractImageSegments(loaded.bytes, { format: appExt, offset: 0 });
                inferredBootSize = suggestBootSizeFromApp(segs.map((s) => [s.loadAddr, s.loadAddr + s.data.length]));
            } catch {
                // Keep default suggestion if parsing fails.
            }
        }
    }

    const bootSize = await pickBootloaderSize(vscode, t, inferredBootSize);
    if (bootSize === null) return null;

    const bootCandidates = rankBootloaderCandidates(images.filter((file) => file !== appFile));
    let bootFile;
    if (bootCandidates.length) {
        const bootPick = await vscode.window.showQuickPick(
            [
                { label: t("deployment.wizardBootProtectOnly"), skip: true },
                ...bootCandidates.map((file) => ({
                    label: file,
                    description: BOOT_NAME.test(file) ? t("deployment.bootHint") : ""
                }))
            ],
            { title: t("deployment.wizardPickBoot") }
        );
        if (!bootPick) return null;
        if (!bootPick.skip) bootFile = bootPick.label;
    }

    const profile = {
        id: "internal-app",
        name: t("deployment.wizardInternalDefaultName"),
        mode: "internal",
        ...(currentTarget ? { target: currentTarget } : {}),
        bootloader: {
            address: 0x08000000,
            size: bootSize,
            ...(bootFile ? { file: bootFile } : {})
        },
        application: {
            file: appFile,
            ...(appAddress !== undefined ? { address: appAddress } : {})
        },
        debug: { strategy: "deployThenReset" }
    };
    return writeProfileToConfig(root, profile);
}

/**
 * @param {any} host
 * @param {any} vscode
 * @param {{ initialMode?: string }} [options]
 * @returns {Promise<{ configFile?: string, fullPath?: string, profile?: Record<string, any>, inspected?: any } | null>}
 */
async function runDeploymentWizard(host, vscode, options = {}) {
    const { initialMode } = options;
    if (vscode.workspace.isTrusted !== true) throw deploymentError("deployment.trust");
    const folder = host._commandContext().folder;
    if (!folder || folder.uri.scheme !== "file") return null;
    const root = folder.uri.fsPath;
    const t = host._t.bind(host);
    const discovered = await discoverWorkspaceArtifacts(folder, vscode);

    let chosenMode = initialMode === "internal" || initialMode === "external" ? initialMode : "";
    if (!chosenMode) {
        /** @type {any[]} */
        const modeItems = [
            {
                label: t("deployment.wizardModeInternal"),
                detail: t("deployment.wizardModeInternalDesc"),
                mode: "internal"
            },
            {
                label: t("deployment.wizardModeExternal"),
                detail: t("deployment.wizardModeExternalDesc"),
                mode: "external"
            }
        ];
        for (const loader of discovered.loaders) {
            modeItems.push({
                label: loader,
                description: t("deployment.inspectLoader"),
                inspectLoader: loader
            });
        }
        const modePick = await vscode.window.showQuickPick(modeItems, {
            title: t("deployment.wizardTitle"),
            placeHolder: t("deployment.wizardModePlaceholder")
        });
        if (!modePick) return null;

        if (modePick.inspectLoader) {
            const loader = await readStldrFile(root, modePick.inspectLoader);
            const copyAction = t("deployment.copySha256");
            const detail = [
                `${loader.file} · ${loader.info.name}`,
                `${hex(loader.info.base)}–${hex(loader.info.end - 1)} (${formatSize(loader.info.size)})`,
                t("deployment.geometry", { sectors: formatSectorSummary(loader.info), page: loader.info.pageSize }),
                `SHA-256 · ${loader.sha256}`
            ].join("\n");
            const btn = await vscode.window.showInformationMessage(
                t("deployment.inspectLoader"),
                { modal: true, detail },
                copyAction
            );
            if (btn === copyAction && vscode.env?.clipboard?.writeText) {
                await vscode.env.clipboard.writeText(loader.sha256);
            }
            return { inspected: loader };
        }
        chosenMode = modePick.mode;
    }

    const currentTarget = host._configurationStore?.snapshot?.()?.probeRsChip || "";
    const result =
        chosenMode === "external"
            ? await runExternalWizard(root, vscode, t, discovered, currentTarget)
            : await runInternalWizard(root, vscode, t, discovered, currentTarget);
    if (!result) return null;

    // Auto-align selected ELF in MCU Config if the new profile specifies a symbol ELF.
    const symRel =
        result.profile.application.symbols ||
        (result.profile.application.file.endsWith(".elf") ? result.profile.application.file : "");
    if (symRel && host._context?.workspaceState?.update) {
        const symAbs = path.join(root, symRel);
        const currentElf = host._context.workspaceState.get(CACHE_KEYS.elfPath);
        if (!currentElf) {
            await host._context.workspaceState.update(CACHE_KEYS.elfPath, symAbs);
            await host._elfView?.refreshBindings?.();
            await host.updateView?.();
        }
    }
    return result;
}

module.exports = {
    discoverWorkspaceArtifacts,
    suggestBootSizeFromApp,
    serializeProfile,
    runDeploymentWizard
};
