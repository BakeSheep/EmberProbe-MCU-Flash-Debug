"use strict";

const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { leavesDirectory, workspaceOutputPath } = require("../fileIdentity");
const { CACHE_KEYS } = require("../cacheKeys");
const { readBoundedFile, parseAddress, parseConfigJson, findConfigFiles, deploymentError } = require("./schema");
const { readStldrFile, formatSectorSummary, formatSize } = require("./stldr");
const {
    readImageRanges,
    internalPartitionIssue,
    externalRangeIssue,
    firstOverlapRange,
    isRamOnlyElf,
    inferRamVectorAddress
} = require("./imageStaging");

const IMAGE_GLOB = "**/*.{elf,ELF,bin,BIN,hex,HEX}";
const LOADER_GLOB = "**/*.{stldr,STLDR}";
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
    const discover = async (glob, limit) => {
        const uris = await vscode.workspace.findFiles(
            new vscode.RelativePattern(folder, glob),
            DISCOVERY_EXCLUDE,
            limit
        );
        return uris
            .map((uri) => toPosix(path.relative(root, uri.fsPath)))
            .filter((file) => file && !leavesDirectory(file))
            .sort();
    };
    const [images, loaders] = await Promise.all([discover(IMAGE_GLOB, 128), discover(LOADER_GLOB, 32)]);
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
        placeHolder: t("deployment.wizardBootSizeHint", { size: formatSize(defaultBytes) })
    });
    if (!picked) return null;
    if (!picked.custom) return picked.bytes;
    const raw = await vscode.window.showInputBox({
        title: t("deployment.wizardBootSize"),
        prompt: t("deployment.wizardBootSizeHint", { size: formatSize(defaultBytes) }),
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
    const fullPath = workspaceOutputPath(root, targetFile);
    let data = { schemaVersion: 1, profiles: [] };
    try {
        if ((await fs.lstat(fullPath)).isSymbolicLink()) throw deploymentError("deployment.path");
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

// Only enumerate filenames in known install directories. Parse a loader after the user picks it.
async function cubeProgrammerLoaders() {
    const bases =
        process.platform === "win32"
            ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
            : [os.homedir(), "/opt", "/usr/local", "/Applications"];
    const dirs = new Set(
        bases
            .filter((base) => base && path.isAbsolute(base))
            .map((base) =>
                path.join(base, "STMicroelectronics", "STM32Cube", "STM32CubeProgrammer", "bin", "ExternalLoader")
            )
    );
    const files = [];
    for (const dir of dirs) {
        const entries = await fs.opendir(dir).catch(() => null);
        if (!entries) continue;
        let visited = 0;
        for await (const entry of entries) {
            if (entry.isFile() && /\.stldr$/i.test(entry.name)) files.push(path.join(dir, entry.name));
            if (files.length >= 256) return files.sort();
            if (++visited >= 512) break;
        }
    }
    return files.sort();
}

async function pickExternalLoader(root, vscode, t, loaders) {
    const title = t("deployment.wizardPickLoader");
    const installed = await cubeProgrammerLoaders();
    let file;
    if (loaders.length || installed.length) {
        const picked = await vscode.window.showQuickPick(
            [
                ...loaders.map((relative) => ({
                    label: relative,
                    description: t("deployment.workspaceLoader"),
                    relative
                })),
                { label: t("deployment.browseLoader"), alwaysShow: true },
                ...installed.map((source) => ({
                    label: path.basename(source),
                    description: "STM32CubeProgrammer",
                    detail: source,
                    source
                }))
            ],
            { title, placeHolder: t("deployment.wizardPickLoaderHint"), matchOnDetail: true }
        );
        if (!picked) return null;
        if (picked.relative) return { loader: await readStldrFile(root, picked.relative), imported: false };
        file = picked.source;
    }
    if (!file) {
        const [uri] =
            (await vscode.window.showOpenDialog({
                title,
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                filters: { "STM32 Flash Loader": ["stldr", "STLDR"] }
            })) || [];
        if (!uri) return null;
        if (uri.scheme !== "file" || !path.isAbsolute(uri.fsPath)) throw deploymentError("deployment.path");
        file = uri.fsPath;
    }
    const relative = path.relative(root, file);
    if (!leavesDirectory(relative)) return { loader: await readStldrFile(root, toPosix(relative)), imported: false };
    const loader = await readStldrFile(path.dirname(file), path.basename(file));
    return { loader, imported: true };
}

async function importLoader(root, vscode, t, loader) {
    const stem = path
        .parse(loader.file)
        .name.replace(/[^a-zA-Z0-9_.-]/g, "_")
        .slice(0, 80);
    const relative = `.vscode/emberprobe/loaders/${stem}-${loader.sha256.slice(0, 12)}.stldr`;
    const action = t("deployment.importLoader");
    const detail = [
        loader.path,
        `${loader.info.name} · ${hex(loader.info.base)}–${hex(loader.info.end - 1)}`,
        relative
    ].join("\n");
    const choice = await vscode.window.showInformationMessage(
        t("deployment.confirmImport"),
        { modal: true, detail },
        action
    );
    if (choice !== action) return null;
    if (vscode.workspace.isTrusted !== true) throw deploymentError("deployment.trust");
    const dest = workspaceOutputPath(root, relative);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    try {
        await fs.writeFile(dest, loader.bytes, { flag: "wx" });
    } catch (error) {
        if (error.code !== "EEXIST") throw error;
    }
    // Never overwrite an existing file, including an earlier import with the same name.
    await readStldrFile(root, relative, loader.sha256);
    return relative;
}

function validateWizardPartition(target, size, ranges, bootFile) {
    const address = 0x08000000;
    const end = address + size;
    if (!size || end > 0x100000000) throw deploymentError("deployment.partition", "bootloader");
    const boot = { address, end };
    const capacityIssue = internalPartitionIssue(target, boot, []);
    if (capacityIssue) throw deploymentError(capacityIssue.key, capacityIssue.params.item);
    const conflicts = ranges
        .filter(([a, b]) => a < end && b > address)
        .map(([a, b]) => ({ start: Math.max(a, address), end: Math.min(b, end) }));
    if (conflicts.length) throw deploymentError("deployment.bootProtected", firstOverlapRange(conflicts));
    // A shared sector can be programmed together only if the user supplied a Bootloader image.
    const issue = internalPartitionIssue(target, boot, ranges, Boolean(bootFile));
    if (issue) throw deploymentError(issue.key, issue.params.item);
}

async function runExternalWizard(root, vscode, t, { images, loaders }, currentTarget) {
    const selected = await pickExternalLoader(root, vscode, t, loaders);
    if (!selected) return null;
    const { loader } = selected;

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

    const ranges = await readImageRanges(root, { file: appFile, format: appExt, address: appAddress });
    for (const [start, end] of ranges) {
        const issue = externalRangeIssue(loader.info, start, end);
        if (issue) throw deploymentError(issue.key, issue.params.item);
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

    if (vscode.workspace.isTrusted !== true) throw deploymentError("deployment.trust");
    validateWizardPartition(currentTarget, bootSize, [], bootFile);
    const loaderFile = selected.imported ? await importLoader(root, vscode, t, loader) : loader.file;
    if (!loaderFile) return null;
    const profile = {
        id: "external-app",
        name: `${loader.info.name} (${formatSize(loader.info.size)})`,
        mode: "external",
        ...(currentTarget ? { target: currentTarget } : {}),
        externalLoader: { file: loaderFile, sha256: loader.sha256 },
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
    if (appExt === "bin") {
        const addrInput = await vscode.window.showInputBox({
            title: t("deployment.wizardAppAddress"),
            prompt: t("deployment.bin", { item: appFile }),
            value: "0x08010000"
        });
        if (addrInput === undefined) return null;
        appAddress = parseAddress(addrInput);
    }
    const ranges = await readImageRanges(root, { file: appFile, format: appExt, address: appAddress });
    const inferredBootSize = suggestBootSizeFromApp(ranges);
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

    if (vscode.workspace.isTrusted !== true) throw deploymentError("deployment.trust");
    validateWizardPartition(currentTarget, bootSize, ranges, bootFile);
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

    const snapshot = host._configurationStore?.snapshot?.() || {};
    const activeBackend = host._backendRouter?.activeBackend?.();
    const currentTarget = activeBackend?.agentTarget?.(snapshot)?.target || snapshot.probeRsChip || snapshot.mcu || "";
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
