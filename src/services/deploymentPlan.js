"use strict";

const path = require("path");
const crypto = require("crypto");
const {
    MAX_IMAGE_BYTES,
    boundedFile,
    readImage,
    bytesAt,
    nonoverlapping,
    integer,
    range,
    invalid,
    hex
} = require("./deploymentImages");

function keys(value, allowed, label) {
    if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).some((key) => !allowed.includes(key))
    )
        throw invalid(`Invalid ${label} properties`);
}
function list(value, label, maximum = 32) {
    if (!Array.isArray(value) || value.length > maximum)
        throw invalid(`${label} must be an array of at most ${maximum} entries`);
    return value;
}
function identifier(value) {
    if (typeof value !== "string" || !/^[a-zA-Z][\w-]{0,63}$/.test(value))
        throw invalid("Invalid deployment identifier");
    return value;
}
function contained(region, address, size) {
    return address >= region.address && address + size <= region.address + region.size;
}
async function workspaceFile(root, value) {
    if (typeof value !== "string" || !value || value.length > 4096 || /[\x00-\x1f]/.test(value))
        throw invalid("Invalid deployment file path");
    const fs = require("fs/promises");
    const actualRoot = await fs.realpath(root),
        file = await fs.realpath(path.resolve(actualRoot, value));
    const relative = path.relative(actualRoot, file);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        throw invalid("Deployment files must be inside the selected workspace");
    return file;
}
function fingerprint(value) {
    return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function publicPlan(plan) {
    return {
        profile: plan.profile,
        scope: plan.scope,
        digest: plan.digest,
        startup: plan.startup,
        runtime: { file: plan.runtime.file, sha256: plan.runtime.sha256, vectorTable: plan.vectorTable },
        configFiles: plan.configFiles.map(({ file, sha256 }) => ({ file, sha256 })),
        partitions: plan.partitions,
        mappings: plan.mappings.map(({ image, storageAddress, address, size }) => ({
            image,
            storageAddress,
            loadAddress: address,
            size
        })),
        images: plan.images.map(({ id, role, partition, file, sha256, format, spans }) => ({
            id,
            role,
            partition,
            file,
            sha256,
            format,
            ranges: spans.map(({ address, size }) => ({ address: hex(address), size }))
        })),
        protectedPartitions: plan.partitions.filter(
            (partition) => plan.scope === "application" && partition.role === "bootloader"
        ),
        targetPreflightRequired: true
    };
}
function partitionsFor(profile) {
    const partitions = list(profile.partitions, "partitions").map((partition) => {
        keys(partition, ["id", "kind", "role", "address", "size"], "partition");
        if (
            !["flash", "ram"].includes(partition.kind) ||
            !["bootloader", "application", "runtime"].includes(partition.role)
        )
            throw invalid("Partition kind or role is invalid");
        const size = integer(partition.size, "partition size");
        if (!size) throw invalid("Partition size must be positive");
        return {
            id: identifier(partition.id),
            kind: partition.kind,
            role: partition.role,
            ...range(integer(partition.address, "partition address"), size)
        };
    });
    nonoverlapping(partitions);
    if (new Set(partitions.map((partition) => partition.id)).size !== partitions.length)
        throw invalid("Duplicate partition id");
    return partitions;
}
function mappingsFor(profile, images, runtime) {
    const mappings = list(profile.runtime.mappings || [], "runtime mappings", 128).map((mapping) => {
        keys(mapping, ["image", "storageAddress", "loadAddress", "size"], "runtime mapping");
        if (!images.some((image) => image.id === mapping.image && image.role === "application"))
            throw invalid("Runtime mapping must reference an application image");
        const size = integer(mapping.size, "mapping size");
        if (!size) throw invalid("Mapping size must be positive");
        return {
            image: mapping.image,
            storageAddress: range(integer(mapping.storageAddress, "storageAddress"), size).address,
            ...range(integer(mapping.loadAddress, "loadAddress"), size)
        };
    });
    nonoverlapping(mappings);
    for (const section of runtime.sections) {
        let stored;
        if (mappings.length) {
            const mapping = mappings.find((item) => contained(item, section.loadAddress, section.size));
            if (!mapping) throw invalid(`No storage mapping for runtime section ${section.name}`);
            const image = images.find((item) => item.id === mapping.image);
            stored = bytesAt(image.spans, mapping.storageAddress + section.loadAddress - mapping.address, section.size);
        } else {
            const image = images.find((item) => item.role === "application" && item.sha256 === runtime.sha256);
            if (!image) throw invalid("A separate runtime ELF requires explicit storage mappings");
            stored = bytesAt(image.spans, section.loadAddress, section.size);
        }
        if (!stored.equals(section.data))
            throw invalid(`Stored image differs from runtime section ${section.name}`, "DEPLOYMENT_RUNTIME_MISMATCH");
    }
    return mappings;
}
async function loadDeploymentPlan(root, name, scope = "application") {
    if (!["application", "all"].includes(scope)) throw invalid("Deployment scope must be application or all");
    const manifest = await boundedFile(await workspaceFile(root, ".vscode/emberprobe.json"), 1024 * 1024);
    let document;
    try {
        document = JSON.parse(manifest.bytes.toString("utf8"));
    } catch {
        throw invalid("Invalid deployment JSON");
    }
    keys(document, ["schemaVersion", "profiles"], "deployment manifest");
    if (document.schemaVersion !== 1) throw invalid("Unsupported deployment schemaVersion");
    const profiles = list(document.profiles, "profiles");
    if (new Set(profiles.map((profile) => identifier(profile?.id))).size !== profiles.length)
        throw invalid("Duplicate profile id");
    const profile = profiles.find((item) => item.id === name);
    if (!profile) throw invalid(`Deployment profile not found: ${name}`);
    keys(profile, ["id", "configFiles", "partitions", "images", "runtime", "startup"], "profile");
    keys(profile.runtime, ["file", "vectorTable", "mappings"], "runtime");
    keys(profile.startup || {}, ["mode", "timeoutMs"], "startup");
    const partitions = partitionsFor(profile);
    const images = [];
    let total = 0;
    for (const entry of list(profile.images, "images")) {
        keys(entry, ["id", "role", "partition", "file", "format", "address", "offset"], "image");
        const id = identifier(entry.id);
        const partition = partitions.find((item) => item.id === entry.partition);
        if (
            !["bootloader", "application"].includes(entry.role) ||
            !partition ||
            partition.kind !== "flash" ||
            partition.role !== entry.role
        )
            throw invalid("Image must belong to a Flash partition with the same role");
        const image = await readImage(await workspaceFile(root, entry.file), entry);
        total += image.bytes.length;
        if (total > MAX_IMAGE_BYTES) throw invalid("Combined deployment image budget exceeded (64 MiB)");
        if (image.spans.some((span) => !contained(partition, span.address, span.size)))
            throw invalid(`Image ${id} has load bytes outside its Flash partition`, "DEPLOYMENT_NOT_FLASH");
        images.push({ ...image, id, role: entry.role, partition: partition.id });
    }
    if (
        !images.some((image) => image.role === "application") ||
        new Set(images.map((image) => image.id)).size !== images.length
    )
        throw invalid("Profiles require application images with distinct ids");
    nonoverlapping(images.flatMap((image) => image.spans));
    if (images.reduce((sum, image) => sum + image.spans.length, 0) > 4096)
        throw invalid("Deployment range budget exceeded (4096)");
    const runtime = await readImage(await workspaceFile(root, profile.runtime.file), { format: "elf" });
    if (total + runtime.bytes.length > MAX_IMAGE_BYTES)
        throw invalid("Combined deployment and runtime budget exceeded (64 MiB)");
    nonoverlapping(runtime.sections);
    nonoverlapping(runtime.sections.map((section) => ({ address: section.loadAddress, size: section.size })));
    if (runtime.sections.reduce((sum, section) => sum + section.size, 0) > MAX_IMAGE_BYTES)
        throw invalid("Runtime transfer budget exceeded (64 MiB)");
    if (!runtime.sections.length || !runtime.sections.some((section) => section.executable && !section.writable))
        throw invalid("Runtime ELF needs allocated sections and immutable executable code");
    const vectorTable = integer(profile.runtime.vectorTable, "vectorTable");
    bytesAt(runtime.sections, vectorTable, 8);
    for (const section of runtime.sections) {
        if (
            !partitions.some((partition) => contained(partition, section.address, section.size)) ||
            !partitions.some((partition) => contained(partition, section.loadAddress, section.size))
        )
            throw invalid(`Runtime section ${section.name} lies outside declared memory`);
    }
    const mappings = mappingsFor(profile, images, runtime);
    const configFiles = [];
    for (const file of list(profile.configFiles || [], "configFiles", 16)) {
        const artifact = await boundedFile(await workspaceFile(root, file), 1024 * 1024);
        if (!/\.(cfg|tcl)$/i.test(artifact.file)) throw invalid("OpenOCD configuration files must be .cfg or .tcl");
        configFiles.push(artifact);
    }
    const mode =
        profile.startup?.mode || (images.some((image) => image.role === "bootloader") ? "bootloader" : "reset");
    const timeoutMs = profile.startup?.timeoutMs ?? 30000;
    if (
        !["reset", "bootloader", "ram"].includes(mode) ||
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 100 ||
        timeoutMs > 120000
    )
        throw invalid("Invalid startup mode or timeoutMs (100..120000)");
    const plan = {
        root,
        profile: name,
        scope,
        partitions,
        images: images.filter((image) => scope === "all" || image.role === "application"),
        runtime,
        vectorTable,
        configFiles,
        mappings,
        startup: { mode, timeoutMs },
        manifestSha256: manifest.sha256
    };
    plan.digest = fingerprint({
        manifest: manifest.sha256,
        scope,
        images: images.map(({ id, file, sha256 }) => ({ id, file, sha256 })),
        runtime: runtime.sha256,
        configFiles: configFiles.map(({ file, sha256 }) => ({ file, sha256 }))
    });
    return plan;
}

module.exports = { loadDeploymentPlan, publicPlan, workspaceFile, fingerprint, contained, keys, list };
