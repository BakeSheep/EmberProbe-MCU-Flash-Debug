"use strict";

const { normalizeSha256, normalizeUid } = require("./schema");
const { formatSectorSummary, formatSize } = require("./stldr");

const SETTING_KEY = "trustedExternalFlash";
const MAX_TRUSTED_ENTRIES = 64;

const hex = (n) => "0x" + (n >>> 0).toString(16).padStart(8, "0").toUpperCase();

function emberprobeConfig(vscode) {
    return vscode?.workspace?.getConfiguration?.("emberprobe") || null;
}

function normalizeTrustEntry(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    try {
        const sha256 = normalizeSha256(raw.sha256);
        const base = Number(raw.base);
        const size = Number(raw.size);
        if (
            !Number.isSafeInteger(base) ||
            base < 0 ||
            !Number.isSafeInteger(size) ||
            size <= 0 ||
            base + size > 0x100000000
        ) {
            return null;
        }
        /** @type {{ sha256: string, base: number, size: number, name?: string, uid?: string }} */
        const entry = {
            sha256,
            base,
            size,
            ...(typeof raw.name === "string" && raw.name.trim() ? { name: raw.name.trim().slice(0, 120) } : {})
        };
        if (raw.uid !== undefined && raw.uid !== "") {
            entry.uid = normalizeUid(raw.uid);
        }
        return entry;
    } catch {
        return null;
    }
}

// Always read ONLY machine/user globalValue — workspace settings can never authorize loader code.
function listTrustedLoaders(vscode) {
    const config = emberprobeConfig(vscode);
    return trustedEntries(config?.inspect?.(SETTING_KEY)?.globalValue);
}

function trustedEntries(raw) {
    if (!Array.isArray(raw)) return [];
    const normalized = [];
    for (const item of raw.slice(0, MAX_TRUSTED_ENTRIES)) {
        const entry = normalizeTrustEntry(item);
        if (entry) normalized.push(entry);
    }
    return normalized;
}

function findTrustMatch(vscode, loaderInfo, sha256, chipUid = "") {
    const normalizedSha = normalizeSha256(sha256);
    let normalizedChipUid = "";
    if (chipUid) {
        try {
            normalizedChipUid = normalizeUid(chipUid);
        } catch {
            normalizedChipUid = "";
        }
    }
    const entries = listTrustedLoaders(vscode).filter(
        (entry) => entry.sha256 === normalizedSha && entry.base === loaderInfo.base && entry.size === loaderInfo.size
    );
    if (!entries.length) return { trusted: false, entry: null, boundUid: null };
    const exactUid = normalizedChipUid ? entries.find((entry) => entry.uid === normalizedChipUid) : null;
    if (exactUid) return { trusted: true, entry: exactUid, boundUid: exactUid.uid };
    const anyChip = entries.find((entry) => !entry.uid);
    if (anyChip) return { trusted: true, entry: anyChip, boundUid: null };
    // When chip UID hasn't been read yet, return an unambiguous bound UID so OpenOCD enforces it at flash time.
    if (!normalizedChipUid && entries.length === 1 && entries[0].uid) {
        return { trusted: true, entry: entries[0], boundUid: entries[0].uid };
    }
    return { trusted: false, entry: null, boundUid: null };
}

async function changeTrust(vscode, change) {
    const config = emberprobeConfig(vscode);
    if (typeof config?.update !== "function") return false;
    // Hosts with shared file storage must compute the new list inside their transaction.
    const transform = (raw) => change(trustedEntries(raw)) ?? raw;
    if (typeof config.updateGlobalValue === "function") return config.updateGlobalValue(SETTING_KEY, transform);
    const current = config.inspect?.(SETTING_KEY)?.globalValue;
    const next = transform(current);
    if (next === current) return false;
    await config.update(SETTING_KEY, next, vscode.ConfigurationTarget?.Global ?? true);
    return true;
}

async function saveTrustEntry(vscode, entry) {
    const normalized = normalizeTrustEntry(entry);
    if (!normalized) return false;
    return changeTrust(vscode, (entries) => {
        const existing = entries.filter(
            (item) =>
                item.sha256 !== normalized.sha256 ||
                item.base !== normalized.base ||
                item.size !== normalized.size ||
                (item.uid || "") !== (normalized.uid || "")
        );
        return [...existing.slice(-(MAX_TRUSTED_ENTRIES - 1)), normalized];
    });
}

async function revokeTrustedLoader(vscode, sha256) {
    const normalizedSha = normalizeSha256(sha256);
    return changeTrust(vscode, (entries) => {
        const next = entries.filter((item) => item.sha256 !== normalizedSha);
        return next.length === entries.length ? null : next;
    });
}

// One-click native confirmation dialog that persists loader trust into User/Global settings.
async function promptToTrustLoader(vscode, t, { file, sha256, info, chipUid = "" }) {
    let validUid = "";
    if (chipUid) {
        try {
            validUid = normalizeUid(chipUid);
        } catch {
            validUid = "";
        }
    }
    const end = Number.isSafeInteger(info.end) ? info.end : info.base + info.size;
    const geometry = t("deployment.geometry", { sectors: formatSectorSummary(info), page: info.pageSize });
    const trustAction = t("deployment.trustLoaderBtn");
    const trustUidAction = validUid ? t("deployment.trustLoaderUidBtn", { uid: `${validUid.slice(0, 8)}…` }) : null;
    const detail = t("deployment.trustDetail", {
        file,
        base: `${hex(info.base)}–${hex(end - 1)}`,
        size: formatSize(info.size),
        geometry,
        sha256
    });
    const buttons = trustUidAction ? [trustAction, trustUidAction] : [trustAction];
    const choice = await vscode.window.showWarningMessage(
        t("deployment.trustPrompt", { name: info.name }),
        { modal: true, detail },
        ...buttons
    );
    if (choice !== trustAction && choice !== trustUidAction) return null;
    const entry = {
        sha256,
        name: info.name,
        base: info.base,
        size: info.size,
        ...(choice === trustUidAction && validUid ? { uid: validUid } : {})
    };
    const saved = await saveTrustEntry(vscode, entry);
    return saved ? entry : null;
}

module.exports = {
    SETTING_KEY,
    normalizeTrustEntry,
    listTrustedLoaders,
    findTrustMatch,
    saveTrustEntry,
    revokeTrustedLoader,
    promptToTrustLoader
};
