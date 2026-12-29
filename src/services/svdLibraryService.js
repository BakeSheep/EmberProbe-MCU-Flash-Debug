"use strict";
const { fileStamp } = require("../fileStamp");

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { XMLParser, XMLValidator } = require("fast-xml-parser");
const { normalizePart } = require("./deviceIdentityService");

const BINDINGS_KEY = "emberprobe.svd.bindings.v1";
const MAX_SVD_BYTES = 32 * 1024 * 1024;

function textValue(value) {
    if (value === null || value === undefined) return "";
    if (typeof value === "object") return String(value["#text"] || value._text || "");
    return String(value);
}

function normalizeVendor(value) {
    return String(value || "")
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "")
        .replace(/^ST$/, "STMICROELECTRONICS")
        .replace(/^NORDIC$/, "NORDICSEMICONDUCTOR")
        .replace(/^SILABS$/, "SILICONLABS");
}

function wildcardMatches(pattern, value) {
    const p = normalizePart(pattern);
    const v = normalizePart(value);
    if (!p || !v) return false;
    const re = new RegExp("^" + p.replace(/[X*?]/g, ".") + "$");
    if (re.test(v) || new RegExp("^" + v.replace(/[X*?]/g, ".") + "$").test(p)) return true;
    const pp = p.replace(/[X*?].*$/, ""),
        vp = v.replace(/[X*?].*$/, "");
    return (pp.length >= 5 && v.startsWith(pp)) || (vp.length >= 5 && p.startsWith(vp));
}

function validateSvdBuffer(buffer, identity = null) {
    if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
    if (!buffer.length || buffer.length > MAX_SVD_BYTES)
        throw Object.assign(new Error("SVD file is empty or exceeds the size limit"), { code: "INVALID_SVD_SIZE" });
    const xml = buffer.toString("utf8");
    if (/<!DOCTYPE|<!ENTITY/i.test(xml))
        throw Object.assign(new Error("SVD files with DTD or external entities are not allowed"), {
            code: "UNSAFE_XML"
        });
    const valid = XMLValidator.validate(xml);
    if (valid !== true)
        throw Object.assign(new Error(`Invalid SVD XML: ${valid.err?.msg || "parse error"}`), {
            code: "INVALID_SVD_XML"
        });
    const parser = new XMLParser({
        ignoreAttributes: false,
        processEntities: false,
        allowBooleanAttributes: false,
        trimValues: true
    });
    const parsed = parser.parse(xml);
    const device = parsed?.device;
    const name = textValue(device?.name).trim();
    const vendor = textValue(device?.vendor).trim();
    const peripherals = device?.peripherals?.peripheral;
    if (!device || !name || !peripherals)
        throw Object.assign(new Error("SVD must contain device/name and at least one peripheral"), {
            code: "INVALID_SVD_STRUCTURE"
        });
    const metadata = {
        device: name,
        vendor,
        version: textValue(device?.version).trim(),
        description: textValue(device?.description).trim(),
        peripheralCount: Array.isArray(peripherals) ? peripherals.length : 1
    };
    return validateSvdIdentity(metadata, identity);
}

function validateSvdIdentity(metadata, identity) {
    const { device, vendor } = metadata;
    if (identity?.device && !wildcardMatches(device, identity.device)) {
        throw Object.assign(new Error(`SVD device ${device} does not match ${identity.device}`), {
            code: "SVD_DEVICE_MISMATCH",
            details: { svdDevice: device, expected: identity.device }
        });
    }
    if (identity?.vendor && vendor && normalizeVendor(identity.vendor) !== normalizeVendor(vendor)) {
        throw Object.assign(new Error(`SVD vendor ${vendor} does not match ${identity.vendor}`), {
            code: "SVD_VENDOR_MISMATCH",
            details: { svdVendor: vendor, expected: identity.vendor }
        });
    }
    return metadata;
}

class SvdLibraryService {
    constructor(options) {
        this.context = options.context;
        this.validationCache = new Map();
        this.bindingVersions = new Map();
        this.hashedFile = null;
        const { SvdModelService } = require("./svdModelService");
        this.validator = new SvdModelService({
            workerPath: options.workerPath || path.join(__dirname, "../svdWorker.js")
        });
        this.root = path.join(options.context.globalStorageUri.fsPath, "svd-library");
    }
    async read(file) {
        const stat = await fs.promises.stat(file);
        if (!stat.isFile() || stat.size > MAX_SVD_BYTES)
            throw Object.assign(new Error("SVD file exceeds the size budget"), { code: "INVALID_SVD_SIZE" });
        const buffer = await fs.promises.readFile(file);
        if (buffer.length > MAX_SVD_BYTES)
            throw Object.assign(new Error("SVD file exceeds the size budget"), { code: "INVALID_SVD_SIZE" });
        return buffer;
    }
    // Peripheral polling resolves the binding several times per round; only a changed file is read and hashed again.
    async readHashed(file) {
        let stat;
        try {
            stat = await fs.promises.stat(file);
        } catch (error) {
            if (this.hashedFile?.file === file) this.hashedFile = null;
            throw error;
        }
        const known = this.hashedFile;
        const stamp = fileStamp(stat);
        if (known?.file === file && known.stamp === stamp) return known;
        const buffer = await this.read(file);
        if (fileStamp(await fs.promises.stat(file)) !== stamp || buffer.length !== stat.size)
            throw Object.assign(new Error("SVD changed while reading"), { code: "SVD_CHANGED" });
        const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
        this.hashedFile = { file, stamp, buffer, sha256 };
        return this.hashedFile;
    }
    validate(buffer, identity = null, digest = crypto.createHash("sha256").update(buffer).digest("hex")) {
        // XML validation depends on the content. A device mismatch can reuse the parsed metadata on later scans.
        let pending = this.validationCache.get(digest);
        if (!pending) {
            pending = this.validator.validate(buffer, null, digest);
            const evict = () => {
                if (this.validationCache.get(digest) === pending) this.validationCache.delete(digest);
            };
            pending.then((metadata) => {
                if (
                    metadata.description.length +
                        metadata.device.length +
                        metadata.vendor.length +
                        metadata.version.length >
                    16384
                )
                    evict();
            }, evict);
        }
        this.validationCache.delete(digest);
        this.validationCache.set(digest, pending);
        while (this.validationCache.size > 128) this.validationCache.delete(this.validationCache.keys().next().value);
        return identity ? pending.then((metadata) => validateSvdIdentity(metadata, identity)) : pending;
    }
    dispose() {
        this.validator.dispose();
        this.validationCache.clear();
        this.hashedFile = null;
    }

    async init() {
        await fs.promises.mkdir(this.root, { recursive: true });
    }

    async acquireLock() {
        await this.init();
        const lockPath = path.join(this.root, ".library.lock");
        for (let attempt = 0; attempt < 40; attempt += 1) {
            try {
                const handle = await fs.promises.open(lockPath, "wx", 0o600);
                await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
                return async () => {
                    await handle.close().catch(() => {});
                    await fs.promises.unlink(lockPath).catch(() => {});
                };
            } catch (error) {
                if (error.code !== "EEXIST") throw error;
                try {
                    const stat = await fs.promises.stat(lockPath);
                    if (Date.now() - stat.mtimeMs > 120000) await fs.promises.unlink(lockPath);
                } catch {
                    /* the lock changed between checks; retry */
                }
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
        }
        throw Object.assign(new Error("The shared SVD library is busy"), { code: "SVD_LIBRARY_BUSY" });
    }

    bindings() {
        return { ...(this.context.globalState.get(BINDINGS_KEY) || {}) };
    }

    bindingStamp(folderUri) {
        const key = folderUri.toString();
        return `${this.bindingVersions.get(key) || 0}:${this.bindings()[key] || ""}`;
    }

    bind(folderUri, hash, expectedStamp) {
        if (!this._bindPending) {
            const p = this._bind(folderUri, hash, expectedStamp).finally(() => {
                if (this._bindPending === p) this._bindPending = null;
            });
            this._bindPending = p;
            return p;
        }
        const next = this._bindPending.then(
            () => this._bind(folderUri, hash, expectedStamp),
            () => this._bind(folderUri, hash, expectedStamp)
        );
        const tracked = next.finally(() => {
            if (this._bindPending === tracked) this._bindPending = null;
        });
        this._bindPending = tracked;
        return next;
    }

    async _bind(folderUri, hash, expectedStamp) {
        const key = folderUri?.toString?.() || String(folderUri || "");
        if (!key)
            throw Object.assign(new Error("A workspace folder is required for SVD binding"), { code: "NO_WORKSPACE" });
        if (expectedStamp !== undefined && this.bindingStamp(folderUri) !== expectedStamp) return false;
        const bindings = this.bindings();
        if (hash) bindings[key] = hash;
        else delete bindings[key];
        const version = (this.bindingVersions.get(key) || 0) + 1;
        this.bindingVersions.set(key, version);
        await this.context.globalState.update(BINDINGS_KEY, bindings);
        return `${version}:${hash || ""}`;
    }

    async importFile(filePath, metadata = {}, identity = null) {
        await this.init();
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile() || stat.size > MAX_SVD_BYTES)
            throw Object.assign(new Error("Selected SVD is not a valid file or is too large"), {
                code: "INVALID_SVD_SIZE"
            });
        const buffer = await this.read(filePath);
        const svd = await this.validate(buffer, identity);
        const hash = crypto.createHash("sha256").update(buffer).digest("hex");
        const releaseLock = await this.acquireLock();
        try {
            const finalDir = path.join(this.root, hash);
            const finalSvd = path.join(finalDir, "device.svd");
            const existing = fs.existsSync(finalDir);
            if (!existing) {
                const tmpDir = path.join(this.root, `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
                await fs.promises.mkdir(tmpDir, { recursive: false });
                try {
                    await fs.promises.writeFile(path.join(tmpDir, "device.svd"), buffer, { flag: "wx" });
                    const record = {
                        schemaVersion: 1,
                        hash,
                        importedAt: new Date().toISOString(),
                        source: metadata.source || "local",
                        sourceUrl: metadata.sourceUrl || "",
                        vendor: metadata.vendor || svd.vendor,
                        device: metadata.device || svd.device,
                        core: metadata.core || "",
                        packageVendor: metadata.packageVendor || "",
                        packageName: metadata.packageName || "",
                        packageVersion: metadata.packageVersion || "",
                        license: metadata.license || "",
                        svd
                    };
                    await fs.promises.writeFile(path.join(tmpDir, "metadata.json"), JSON.stringify(record, null, 2), {
                        flag: "wx"
                    });
                    try {
                        await fs.promises.rename(tmpDir, finalDir);
                    } catch (error) {
                        if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
                        await fs.promises.rm(tmpDir, { recursive: true, force: true });
                    }
                } catch (error) {
                    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
                    throw error;
                }
            }
            if (!(await fs.promises.lstat(finalDir)).isDirectory()) throw new Error("Invalid SVD library directory");
            this.hashedFile = null;
            const entry = await fs.promises.lstat(finalSvd).catch((error) => {
                if (error.code !== "ENOENT") throw error;
                return null;
            });
            if (!entry?.isFile() || entry.size !== buffer.length || (await this.readHashed(finalSvd)).sha256 !== hash) {
                const temp = `${finalSvd}.tmp-${crypto.randomBytes(8).toString("hex")}`;
                try {
                    await fs.promises.writeFile(temp, buffer, { flag: "wx" });
                    await fs.promises.rename(temp, finalSvd);
                } finally {
                    await fs.promises.rm(temp, { force: true });
                }
                this.hashedFile = null;
                if ((await this.readHashed(finalSvd)).sha256 !== hash)
                    throw new Error("SVD library file hash mismatch");
            }
            if (existing && metadata && Object.values(metadata).some(Boolean)) {
                const previous = (await this.metadata(hash)) || {};
                const enriched = {
                    ...previous,
                    source: metadata.source || previous.source || "local",
                    sourceUrl: metadata.sourceUrl || previous.sourceUrl || "",
                    vendor: metadata.vendor || previous.vendor || svd.vendor,
                    device: metadata.device || previous.device || svd.device,
                    core: metadata.core || previous.core || "",
                    packageVendor: metadata.packageVendor || previous.packageVendor || "",
                    packageName: metadata.packageName || previous.packageName || "",
                    packageVersion: metadata.packageVersion || previous.packageVersion || "",
                    license: metadata.license || previous.license || "",
                    hash,
                    svd
                };
                const metadataPath = path.join(finalDir, "metadata.json");
                const tmpMetadata = `${metadataPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
                await fs.promises.writeFile(tmpMetadata, JSON.stringify(enriched, null, 2), { flag: "wx" });
                await fs.promises.rename(tmpMetadata, metadataPath);
            }
            return { hash, path: finalSvd, metadata: await this.metadata(hash), svd };
        } finally {
            await releaseLock();
        }
    }

    async metadata(hash) {
        try {
            return JSON.parse(await fs.promises.readFile(path.join(this.root, hash, "metadata.json"), "utf8"));
        } catch {
            return null;
        }
    }

    async resolveBound(folderUri, identity = null, options = {}) {
        const key = folderUri?.toString?.() || String(folderUri || "");
        const hash = this.bindings()[key];
        if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;
        const stamp = this.bindingStamp(folderUri);
        // The manager treats null as an invalid binding. A file being republished is
        // transient: retry once, then let the caller defer rather than rediscover it.
        for (let attempt = 0; ; attempt++) {
            try {
                const entry = await this.resolveEntry(hash, identity);
                if (this.bindingStamp(folderUri) !== stamp) return null;
                return { ...entry, source: "binding" };
            } catch (error) {
                if (error.code === "SVD_CHANGED") {
                    if (this.bindingStamp(folderUri) !== stamp) return null;
                    if (attempt === 0) continue;
                    throw error;
                }
                if (!options.readOnly) await this.bind(folderUri, "", stamp);
                return null;
            }
        }
    }

    async resolveEntry(hash, identity = null) {
        if (typeof hash !== "string" || !/^[a-f0-9]{64}$/i.test(hash))
            throw Object.assign(new Error("Invalid SVD library ID"), { code: "INVALID_SVD_ID" });
        const file = path.join(this.root, hash, "device.svd");
        const { buffer, sha256 } = await this.readHashed(file);
        if (sha256.toLowerCase() !== hash.toLowerCase())
            throw Object.assign(new Error("SVD library file hash mismatch"), { code: "INVALID_SVD_ID" });
        const svd = await this.validate(buffer, identity, sha256);
        return { hash, path: file, metadata: await this.metadata(hash), svd, buffer, sha256 };
    }

    async list() {
        await this.init();
        const entries = [];
        for (const name of await fs.promises.readdir(this.root)) {
            if (!/^[a-f0-9]{64}$/i.test(name)) continue;
            try {
                const { hash, path, metadata, svd } = await this.resolveEntry(name);
                entries.push({ hash, path, metadata, svd });
            } catch {
                /* ignore corrupt entries */
            }
        }
        return entries;
    }

    async findCompatible(identity) {
        const matches = [];
        for (const entry of await this.list()) {
            try {
                if (identity?.device && !wildcardMatches(entry.svd.device, identity.device)) continue;
                if (
                    identity?.vendor &&
                    entry.svd.vendor &&
                    normalizeVendor(identity.vendor) !== normalizeVendor(entry.svd.vendor)
                )
                    continue;
                matches.push(entry);
            } catch {
                /* incompatible */
            }
        }
        return matches;
    }
}

module.exports = {
    SvdLibraryService,
    BINDINGS_KEY,
    MAX_SVD_BYTES,
    validateSvdBuffer,
    wildcardMatches,
    normalizeVendor
};
