"use strict";

const fs = require("fs/promises");
const path = require("path");
const { canonicalFile, leavesDirectory } = require("../fileIdentity");

const CONFIG_FILES = Object.freeze([".vscode/emberprobe.json", "emberprobe.json"]);
const DEPLOYMENT_MODES = Object.freeze(["internal", "external"]);
const DEBUG_STRATEGIES = Object.freeze(["deployThenReset", "ramDirectLoad", "noDownload"]);
const IMAGE_FORMATS = Object.freeze(["elf", "hex", "bin"]);
const MAX_CONFIG_BYTES = 128 * 1024;
const MAX_PROFILES = 32;
const MAX_EXTRA_IMAGES = 16;

function deploymentError(i18nKey, item = "", details = undefined) {
    const suffix = item ? ` ${item}` : "";
    return Object.assign(new Error(`${i18nKey}${suffix}`), {
        code: i18nKey,
        i18nKey,
        i18nParams: { item: String(item || "") },
        ...(details ? { details } : {})
    });
}

function assertObjectKeys(value, allowed, errorKey = "deployment.invalid") {
    if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).some((key) => !allowed.includes(key))
    ) {
        throw deploymentError(errorKey);
    }
}

function assertRelativePath(file) {
    if (
        typeof file !== "string" ||
        !file.trim() ||
        file.length > 4096 ||
        /[\x00-\x1f:]/.test(file) ||
        path.win32.isAbsolute(file) ||
        file.split(/[\\/]/).includes("..")
    ) {
        throw deploymentError("deployment.path", typeof file === "string" ? file : "");
    }
}

function parseAddress(value, signed = false) {
    if (
        (typeof value !== "number" && typeof value !== "string") ||
        (typeof value === "number" && !Number.isSafeInteger(value)) ||
        !/^-?(?:0x[0-9a-f]+|\d+)$/i.test(String(value).trim())
    ) {
        throw deploymentError("deployment.address");
    }
    const text = String(value).trim();
    const negative = text.startsWith("-");
    const parsed = BigInt(negative ? text.slice(1) : text) * (negative ? -1n : 1n);
    const min = signed ? -0xffffffffn : 0n;
    if (parsed < min || parsed > 0xffffffffn) throw deploymentError("deployment.address");
    return Number(parsed);
}

// Accept uppercase hashes from Windows Get-FileHash and normalize to lowercase.
function normalizeSha256(value) {
    const text = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!/^[a-f0-9]{64}$/.test(text)) throw deploymentError("deployment.loaderHash");
    return text;
}

// Accept UID copied from Chip Info (with optional 0x prefix, spaces or hyphens).
function normalizeUid(value) {
    const cleaned =
        typeof value === "string"
            ? value
                  .trim()
                  .replace(/^0x/i, "")
                  .replace(/[\s_-]+/g, "")
                  .toUpperCase()
            : "";
    if (!/^[0-9A-F]{24}$/.test(cleaned) || /^(?:0{24}|F{24})$/.test(cleaned)) {
        throw deploymentError("deployment.uidInvalid");
    }
    return cleaned;
}

function inferImageFormat(file, explicitFormat) {
    assertRelativePath(file);
    const ext = path.extname(file).slice(1).toLowerCase();
    const format = explicitFormat !== undefined ? String(explicitFormat).toLowerCase() : ext;
    if (!IMAGE_FORMATS.includes(format) || (ext && IMAGE_FORMATS.includes(ext) && ext !== format)) {
        throw deploymentError("deployment.format", file);
    }
    return format;
}

async function readBoundedFile(root, relativeFile, limit) {
    assertRelativePath(relativeFile);
    const base = await canonicalFile(root);
    const resolved = await canonicalFile(path.resolve(base, relativeFile)).catch(() => {
        throw deploymentError("deployment.missing", relativeFile);
    });
    if (leavesDirectory(path.relative(base, resolved))) throw deploymentError("deployment.path", relativeFile);
    const before = await fs.stat(resolved);
    if (!before.isFile() || !before.size || before.size > limit) {
        throw deploymentError("deployment.size", relativeFile);
    }
    const handle = await fs.open(resolved, "r");
    try {
        const bytes = Buffer.alloc(before.size);
        let bytesRead = 0;
        while (bytesRead < bytes.length) {
            const chunk = await handle.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead);
            if (!chunk.bytesRead) break;
            bytesRead += chunk.bytesRead;
        }
        const after = await handle.stat();
        if (
            bytesRead !== bytes.length ||
            before.size !== after.size ||
            before.mtimeMs !== after.mtimeMs ||
            before.ino !== after.ino
        ) {
            throw deploymentError("deployment.changed", relativeFile);
        }
        return { path: resolved, bytes, mtimeMs: after.mtimeMs, size: after.size };
    } finally {
        await handle.close();
    }
}

function normalizeBootloader(raw) {
    if (raw === undefined) return null;
    assertObjectKeys(raw, ["address", "size", "file", "format", "offset", "sha256"]);
    const address = parseAddress(raw.address);
    const size = parseAddress(raw.size);
    if (!size || address + size > 0x100000000) throw deploymentError("deployment.partition", "bootloader");
    /** @type {{ address: number, size: number, end: number, file?: string, format?: string, offset?: number, sha256?: string }} */
    const result = { address, size, end: address + size };
    if (raw.file !== undefined) {
        const format = inferImageFormat(raw.file, raw.format);
        if (format === "bin" && raw.offset !== undefined) throw deploymentError("deployment.address");
        result.file = raw.file;
        result.format = format;
        result.offset = format === "bin" ? 0 : raw.offset !== undefined ? parseAddress(raw.offset, true) : 0;
    }
    if (raw.sha256 !== undefined) result.sha256 = normalizeSha256(raw.sha256);
    return result;
}

function normalizeApplication(raw, mode) {
    assertObjectKeys(raw, ["file", "format", "address", "offset", "maxSize", "symbols"]);
    const format = inferImageFormat(raw.file, raw.format);
    let address;
    let offset = 0;
    if (format === "bin") {
        if (raw.offset !== undefined) throw deploymentError("deployment.address");
        if (raw.address !== undefined) address = parseAddress(raw.address);
        else if (mode !== "external") throw deploymentError("deployment.bin", raw.file);
    } else {
        if (raw.address !== undefined) throw deploymentError("deployment.address");
        if (raw.offset !== undefined) offset = parseAddress(raw.offset, true);
    }
    let maxSize;
    if (raw.maxSize !== undefined) {
        maxSize = parseAddress(raw.maxSize);
        if (!maxSize) throw deploymentError("deployment.partition", "application");
    }
    let symbols;
    if (raw.symbols !== undefined) {
        assertRelativePath(raw.symbols);
        if (!/\.elf$/i.test(raw.symbols)) throw deploymentError("deployment.format", raw.symbols);
        symbols = raw.symbols;
    } else if (format === "elf") {
        symbols = raw.file;
    }
    return {
        file: raw.file,
        format,
        ...(address !== undefined ? { address } : {}),
        offset,
        ...(maxSize !== undefined ? { maxSize } : {}),
        ...(symbols ? { symbols } : {})
    };
}

function normalizeExtraImages(list, mode) {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.length > MAX_EXTRA_IMAGES) throw deploymentError("deployment.invalid");
    const seen = new Set(["bootloader", "application"]);
    return list.map((entry, index) => {
        assertObjectKeys(entry, ["id", "name", "file", "format", "address", "offset", "storage", "destination"]);
        const rawId = entry.id !== undefined ? entry.id : entry.name !== undefined ? entry.name : `extra-${index + 1}`;
        if (typeof rawId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(rawId) || seen.has(rawId)) {
            throw deploymentError("deployment.invalid");
        }
        seen.add(rawId);
        const format = inferImageFormat(entry.file, entry.format);
        let address;
        let offset = 0;
        if (format === "bin") {
            if (entry.offset !== undefined || entry.address === undefined) {
                throw deploymentError("deployment.bin", entry.file);
            }
            address = parseAddress(entry.address);
        } else {
            if (entry.address !== undefined) throw deploymentError("deployment.address");
            if (entry.offset !== undefined) offset = parseAddress(entry.offset, true);
        }
        const rawStorage = entry.storage !== undefined ? entry.storage : entry.destination;
        const storage = rawStorage !== undefined ? rawStorage : "auto";
        if (storage !== "auto" && !DEPLOYMENT_MODES.includes(storage)) throw deploymentError("deployment.invalid");
        return {
            id: rawId,
            file: entry.file,
            format,
            ...(address !== undefined ? { address } : {}),
            offset,
            storage: storage === "auto" ? (mode === "external" ? "auto" : "internal") : storage
        };
    });
}

function normalizeDebug(raw) {
    if (raw === undefined) return {};
    assertObjectKeys(raw, ["strategy", "ramVectorAddress"]);
    /** @type {{ strategy?: string, ramVectorAddress?: number }} */
    const result = {};
    if (raw.strategy !== undefined) {
        if (!DEBUG_STRATEGIES.includes(raw.strategy)) throw deploymentError("deployment.invalid");
        result.strategy = raw.strategy;
    }
    if (raw.ramVectorAddress !== undefined) result.ramVectorAddress = parseAddress(raw.ramVectorAddress);
    return result;
}

function normalizeProfile(raw) {
    assertObjectKeys(raw, [
        "id",
        "name",
        "mode",
        "target",
        "externalLoader",
        "bootloader",
        "application",
        "extraImages",
        "debug"
    ]);
    if (typeof raw.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(raw.id)) {
        throw deploymentError("deployment.invalid");
    }
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 120) : raw.id;
    const mode = raw.mode !== undefined ? raw.mode : raw.externalLoader ? "external" : "internal";
    if (!DEPLOYMENT_MODES.includes(mode)) throw deploymentError("deployment.invalid");
    if (raw.target !== undefined && (typeof raw.target !== "string" || !/^[a-zA-Z0-9_.+-]{1,128}$/.test(raw.target))) {
        throw deploymentError("deployment.invalid");
    }
    let externalLoader = null;
    if (mode === "external") {
        assertObjectKeys(raw.externalLoader, ["file", "sha256"], "deployment.loaderHash");
        assertRelativePath(raw.externalLoader.file);
        if (!/\.stldr$/i.test(raw.externalLoader.file)) throw deploymentError("deployment.loaderHash");
        externalLoader = {
            file: raw.externalLoader.file,
            sha256: normalizeSha256(raw.externalLoader.sha256)
        };
    } else if (raw.externalLoader !== undefined) {
        throw deploymentError("deployment.invalid");
    }
    const bootloader = normalizeBootloader(raw.bootloader);
    const application = normalizeApplication(raw.application, mode);
    const extraImages = normalizeExtraImages(raw.extraImages, mode);
    const debug = normalizeDebug(raw.debug);
    return {
        id: raw.id,
        name,
        mode,
        ...(raw.target ? { target: raw.target } : {}),
        externalLoader,
        bootloader,
        application,
        extraImages,
        debug
    };
}

function parseConfigJson(text) {
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        throw deploymentError("deployment.invalid");
    }
    assertObjectKeys(data, ["$schema", "schemaVersion", "profiles"]);
    if (
        data.schemaVersion !== 1 ||
        !Array.isArray(data.profiles) ||
        !data.profiles.length ||
        data.profiles.length > MAX_PROFILES
    ) {
        throw deploymentError("deployment.invalid");
    }
    const seen = new Set();
    const profiles = data.profiles.map((entry) => {
        const profile = normalizeProfile(entry);
        if (seen.has(profile.id)) throw deploymentError("deployment.invalid");
        seen.add(profile.id);
        return profile;
    });
    return { schemaVersion: 1, profiles };
}

async function findConfigFiles(root) {
    const found = [];
    for (const file of CONFIG_FILES) {
        const stat = await fs.lstat(path.join(root, file)).catch((error) => {
            if (error.code !== "ENOENT") throw error;
            return null;
        });
        if (stat) found.push(file);
    }
    return found;
}

async function loadDeploymentConfig(root) {
    const files = await findConfigFiles(root);
    if (!files.length) return null;
    const allProfiles = [];
    const seen = new Set();
    for (const file of files) {
        const { bytes } = await readBoundedFile(root, file, MAX_CONFIG_BYTES);
        const { profiles } = parseConfigJson(bytes.toString("utf8"));
        for (const profile of profiles) {
            if (seen.has(profile.id)) throw deploymentError("deployment.invalid");
            seen.add(profile.id);
            allProfiles.push({ ...profile, configFile: file });
        }
    }
    return { files, profiles: allProfiles };
}

module.exports = {
    CONFIG_FILES,
    DEPLOYMENT_MODES,
    DEBUG_STRATEGIES,
    IMAGE_FORMATS,
    MAX_CONFIG_BYTES,
    deploymentError,
    assertRelativePath,
    parseAddress,
    normalizeSha256,
    normalizeUid,
    inferImageFormat,
    readBoundedFile,
    normalizeProfile,
    parseConfigJson,
    findConfigFiles,
    loadDeploymentConfig
};
