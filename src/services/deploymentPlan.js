"use strict";

const fs = require("fs/promises");
const path = require("path");
const { createHash } = require("crypto");
const { canonicalFile, leavesDirectory } = require("../fileIdentity");
const { readElf32Header, EM_ARM } = require("../elfFormat");
const { MAX_ELF_BYTES } = require("../elfFile");
const { inspectStldr, supportsLayout, LAYOUT, BASE, SIZE } = require("../hardware/stldrInfo");
const { address } = require("./debugImages");
const { imageBufferRanges } = require("./flashImageBounds");

function invalid(i18nKey, item = "") {
    return Object.assign(new Error(i18nKey + " " + item), { i18nKey, i18nParams: { item } });
}

function keys(value, allowed) {
    if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).some((k) => !allowed.includes(k))
    )
        throw invalid("deployment.invalid");
}

function entries(values) {
    if (!Array.isArray(values) || !values.length || values.length > 32) throw invalid("deployment.invalid");
    const seen = new Set();
    for (const value of values) {
        if (typeof value?.id !== "string" || !/^[a-zA-Z][\w-]{0,63}$/.test(value.id) || seen.has(value.id))
            throw invalid("deployment.invalid");
        seen.add(value.id);
    }
    return values;
}

function literal(value, signed = false) {
    try {
        return address(value, signed);
    } catch {
        throw invalid("deployment.address");
    }
}

function checkPath(file) {
    if (
        typeof file !== "string" ||
        !file.trim() ||
        file.length > 4096 ||
        /[\x00-\x1f:]/.test(file) ||
        path.win32.isAbsolute(file) ||
        file.split(/[\\/]/).includes("..")
    )
        throw invalid("deployment.path");
}

async function readFile(root, file, limit) {
    checkPath(file);
    const resolved = await canonicalFile(path.resolve(root, file)).catch(() => {
        throw invalid("deployment.missing", file);
    });
    if (leavesDirectory(path.relative(root, resolved))) throw invalid("deployment.path");
    const before = await fs.stat(resolved);
    if (!before.isFile() || !before.size || before.size > limit) throw invalid("deployment.size", file);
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
        )
            throw invalid("deployment.changed", file);
        return bytes;
    } finally {
        await handle.close();
    }
}

function checkOverlap(spans) {
    spans.sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i++) {
        if (spans[i].start < spans[i - 1].end)
            throw invalid("deployment.overlap", spans[i - 1].id + " / " + spans[i].id);
    }
}

function imageSpec(image) {
    checkPath(image.file);
    const format = path.extname(image.file).slice(1).toLowerCase();
    if (!["elf", "hex", "bin"].includes(format) || (image.format !== undefined && image.format !== format))
        throw invalid("deployment.format", image.file);
    if (format === "bin") {
        if (image.offset !== undefined || image.address === undefined) throw invalid("deployment.bin", image.file);
        return { format, address: literal(image.address) };
    }
    if (image.address !== undefined) throw invalid("deployment.address");
    return { format, offset: literal(image.offset === undefined ? 0 : image.offset, true) };
}

function profileSpec(profile) {
    keys(profile, ["id", "target", "externalLoader", "partitions", "images"]);
    if (
        profile.target !== undefined &&
        (typeof profile.target !== "string" || !/^[a-zA-Z0-9_.+-]{1,128}$/.test(profile.target))
    )
        throw invalid("deployment.invalid");
    if (profile.externalLoader !== undefined) {
        keys(profile.externalLoader, ["file", "sha256", "layout", "board", "symbols"]);
        const { layout, board, symbols } = profile.externalLoader;
        if (layout !== undefined || board !== undefined || symbols !== undefined) {
            if (
                layout !== LAYOUT ||
                profile.target !== "STM32H750VB" ||
                typeof board !== "string" ||
                !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(board)
            )
                throw invalid("deployment.layout");
            checkPath(symbols);
            if (!/\.elf$/i.test(symbols)) throw invalid("deployment.layout");
        }
        checkPath(profile.externalLoader.file);
        if (
            !/\.stldr$/i.test(profile.externalLoader.file) ||
            typeof profile.externalLoader.sha256 !== "string" ||
            !/^[a-f0-9]{64}$/.test(profile.externalLoader.sha256)
        )
            throw invalid("deployment.loaderHash");
    }
    const partitions = entries(profile.partitions).map((p) => {
        keys(p, ["id", "kind", "role", "address", "size"]);
        const start = Number(literal(p.address)),
            size = Number(literal(p.size));
        if (
            !size ||
            start + size > 0x100000000 ||
            p.kind !== "flash" ||
            !["bootloader", "application"].includes(p.role)
        )
            throw invalid("deployment.partition", p.id);
        return { id: p.id, role: p.role, start, end: start + size };
    });
    checkOverlap(partitions);
    const images = entries(profile.images).map((image) => {
        keys(image, ["id", "role", "partition", "file", "format", "address", "offset"]);
        const region = partitions.find((p) => p.id === image.partition);
        if (!region || region.role !== image.role) throw invalid("deployment.partition", image.id);
        return { ...image, ...imageSpec(image) };
    });
    if (!images.some((i) => i.role === "application")) throw invalid("deployment.invalid");
    return { id: profile.id, target: profile.target, externalLoader: profile.externalLoader, partitions, images };
}

async function loadProfiles(root, file) {
    const bytes = await readFile(await canonicalFile(root), file, 128 * 1024);
    let data;
    try {
        data = JSON.parse(bytes.toString("utf8"));
    } catch {
        throw invalid("deployment.invalid");
    }
    keys(data, ["schemaVersion", "profiles"]);
    if (data.schemaVersion !== 1) throw invalid("deployment.invalid");
    return entries(data.profiles).map(profileSpec);
}

async function readLoader(root, file, expected = undefined) {
    checkPath(file);
    if (!/\.stldr$/i.test(file)) throw invalid("deployment.loaderHash");
    const bytes = await readFile(await canonicalFile(root), file, 16 * 1024 * 1024);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (expected !== undefined && sha256 !== expected) throw invalid("deployment.loaderHash");
    try {
        return { bytes, sha256, info: inspectStldr(bytes) };
    } catch {
        throw invalid("deployment.loaderFormat", file);
    }
}

function externalPlan(profile, info) {
    const region = profile.partitions.find((p) => p.role === "application");
    const boot = profile.partitions.find((p) => p.role === "bootloader");
    const apps = profile.images.filter((i) => i.role === "application");
    if (
        !supportsLayout(info) ||
        profile.partitions.length !== 2 ||
        boot?.start !== 0x08000000 ||
        boot.end !== 0x08020000 ||
        region?.start !== BASE ||
        region.end > BASE + SIZE ||
        (region.end - BASE) % info.sector ||
        apps.length !== 1 ||
        apps[0].format !== "bin" ||
        Number(apps[0].address) !== BASE
    )
        throw invalid("deployment.layout");
    return { ...info, applicationBytes: region.end - BASE };
}

async function buildPlan(root, profile, includeBootloader = false, collect = undefined, collectLoader = undefined) {
    const base = await canonicalFile(root);
    let storage;
    let remaining = MAX_ELF_BYTES;
    if (profile.externalLoader) {
        const { file, sha256, layout } = profile.externalLoader;
        const loader = await readLoader(base, file, sha256);
        if (layout) {
            const symbols = await readFile(base, profile.externalLoader.symbols, remaining);
            remaining -= symbols.length;
            let ranges;
            try {
                if (readElf32Header(symbols).machine !== EM_ARM) throw invalid("deployment.layout");
                ranges = imageBufferRanges(symbols, {});
            } catch {
                throw invalid("deployment.ramElf");
            }
            if (
                !ranges.some(([a, b]) => a >= 0x24000000 && b <= 0x24080000) ||
                ranges.some(([a, b]) => !(a >= 0x24000000 && b <= 0x24080000) && !(a >= 0x20000000 && b <= 0x20020000))
            )
                throw invalid("deployment.ramElf");
            storage = {
                ...externalPlan(profile, loader.info),
                symbolsSha256: createHash("sha256").update(symbols).digest("hex")
            };
        }
        collectLoader?.(loader.bytes);
    }
    const images = [],
        spans = [];
    for (const image of entries(profile.images)) {
        if (image.role === "bootloader" && includeBootloader !== true) continue;
        const spec = imageSpec(image);
        const bytes = await readFile(base, image.file, remaining);
        remaining -= bytes.length;
        let ranges;
        try {
            ranges = imageBufferRanges(bytes, spec);
        } catch (error) {
            throw invalid("deployment.parse", image.file + " · " + error.message);
        }
        if (!ranges.length) throw invalid("deployment.parse", image.file);
        const region = profile.partitions?.find((p) => p.id === image.partition);
        for (const [start, end] of ranges) {
            if (
                profile.partitions &&
                (!region || region.role !== image.role || start < region.start || end > region.end)
            )
                throw invalid("deployment.outside", image.id);
            spans.push({ start, end, id: image.id });
        }
        collect?.(image, bytes, ranges);
        images.push({ ...image, ...spec, ranges, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
    if (!images.length) throw invalid("deployment.invalid");
    checkOverlap(spans);
    const plan = {
        profile: profile.id,
        storage,
        target: profile.target,
        externalLoader: profile.externalLoader,
        partitions: profile.partitions,
        images
    };
    return { ...plan, digest: createHash("sha256").update(JSON.stringify(plan)).digest("hex") };
}

module.exports = { loadProfiles, buildPlan, invalid, readLoader };
