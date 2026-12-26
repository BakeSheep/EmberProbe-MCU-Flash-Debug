"use strict";

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { EM_ARM, readElf32Header } = require("../elfFormat");
const { FLASH_LAYOUTS, normalizeNativeFlashChip } = require("../hardware/native-flash-options");
const { MAX_ELF_BYTES } = require("../elfFile");
const { physicalElfSegments, writeSegmentElf } = require("../services/flashImageBounds");
const { deploymentError, readBoundedFile } = require("./schema");
const { readStldrFile, sectorSpanForRange } = require("./stldr");

const MAX_SEGMENTS = 1024;
const BUILD_DRIFT_MS = 10_000;

// Pure JS Intel HEX payload decoder supporting extended linear/segment addresses and strict checksums.
function decodeIntelHex(bytes, offset = 0) {
    const text = bytes.toString("ascii");
    const lines = text.split(/\r?\n/);
    let upper = 0;
    let sawEof = false;
    const pieces = [];
    let totalBytes = 0;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (!line.startsWith(":") || line.length < 11 || line.length % 2 === 0) {
            throw new Error("Malformed Intel HEX record");
        }
        const byteCount = parseInt(line.slice(1, 3), 16);
        const addr16 = parseInt(line.slice(3, 7), 16);
        const recordType = parseInt(line.slice(7, 9), 16);
        if (line.length !== 11 + byteCount * 2) throw new Error("Truncated Intel HEX record");
        let sum = 0;
        const recordBytes = Buffer.alloc(byteCount + 5);
        for (let i = 0; i < recordBytes.length; i++) {
            const val = parseInt(line.slice(1 + i * 2, 3 + i * 2), 16);
            if (!Number.isFinite(val)) throw new Error("Invalid hex digit in Intel HEX");
            recordBytes[i] = val;
            sum = (sum + val) & 0xff;
        }
        if (sum !== 0) throw new Error("Intel HEX checksum mismatch");
        const payload = recordBytes.subarray(4, 4 + byteCount);

        if (recordType === 0x00) {
            if (!byteCount) continue;
            const loadAddr = upper + addr16 + offset;
            if (!Number.isSafeInteger(loadAddr) || loadAddr < 0 || loadAddr + byteCount > 0x100000000) {
                throw new Error("Intel HEX address outside 32-bit range");
            }
            totalBytes += byteCount;
            if (totalBytes > MAX_ELF_BYTES) throw new Error("Intel HEX payload exceeds 64 MiB limit");
            pieces.push({ loadAddr, data: Buffer.from(payload) });
        } else if (recordType === 0x01) {
            sawEof = true;
            break;
        } else if (recordType === 0x02) {
            if (byteCount !== 2) throw new Error("Invalid Intel HEX extended segment address");
            upper = payload.readUInt16BE(0) * 16;
        } else if (recordType === 0x04) {
            if (byteCount !== 2) throw new Error("Invalid Intel HEX extended linear address");
            upper = payload.readUInt16BE(0) * 0x10000;
        } else if (recordType === 0x03 || recordType === 0x05) {
            // Start segment/linear address records carry no flash payload.
        } else {
            throw new Error(`Unsupported Intel HEX record type 0x${recordType.toString(16)}`);
        }
    }
    if (!sawEof) throw new Error("Intel HEX missing EOF record");
    if (!pieces.length) return [];

    pieces.sort((a, b) => a.loadAddr - b.loadAddr);
    const merged = [];
    for (const piece of pieces) {
        const last = merged.at(-1);
        if (last && piece.loadAddr < last.loadAddr + last.size) {
            throw new Error("Intel HEX contains overlapping records");
        }
        if (last && piece.loadAddr === last.loadAddr + last.size) {
            last.chunks.push(piece.data);
            last.size += piece.data.length;
        } else {
            merged.push({ loadAddr: piece.loadAddr, chunks: [piece.data], size: piece.data.length });
        }
    }
    return merged.map(({ loadAddr, chunks }) => ({
        loadAddr,
        data: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)
    }));
}

function extractImageSegments(bytes, spec) {
    if (spec.format === "bin") {
        const loadAddr = Number(spec.address);
        if (!Number.isSafeInteger(loadAddr) || loadAddr < 0 || loadAddr + bytes.length > 0x100000000) {
            throw new Error("BIN address exceeds 32-bit range");
        }
        return [{ loadAddr, data: bytes }];
    }
    if (spec.format === "hex") {
        return decodeIntelHex(bytes, spec.offset || 0);
    }
    if (spec.format === "elf") {
        const elf = physicalElfSegments(bytes, spec.offset || 0);
        return elf.segments.map((seg) => ({
            loadAddr: seg.loadAddr,
            flags: seg.flags,
            data: bytes.subarray(seg.fileOffset, seg.fileOffset + seg.size)
        }));
    }
    throw new Error(`Unsupported format: ${spec.format}`);
}

function checkedImageSegments(bytes, spec, limit) {
    let segments;
    try {
        segments = extractImageSegments(bytes, spec);
    } catch (error) {
        throw deploymentError("deployment.parse", `${spec.file} · ${error.message}`);
    }
    if (!segments.length) throw deploymentError("deployment.parse", spec.file);
    if (segments.length > limit) throw deploymentError("deployment.transfer", spec.file);
    return segments;
}

async function readImageRanges(root, spec) {
    const loaded = await readBoundedFile(root, spec.file, MAX_ELF_BYTES);
    const segments = checkedImageSegments(loaded.bytes, spec, MAX_SEGMENTS);
    return segments.map((segment) => [segment.loadAddr, segment.loadAddr + segment.data.length]);
}

function assertNoOverlap(spans) {
    const sorted = [...spans].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].start < sorted[i - 1].end) {
            throw deploymentError("deployment.overlap", `${sorted[i - 1].label} / ${sorted[i].label}`);
        }
    }
}

function inferRamVectorAddress(elfBytes) {
    try {
        const header = readElf32Header(elfBytes);
        if (header.machine !== EM_ARM) return null;
        const elf = physicalElfSegments(elfBytes, 0);
        // Only infer executable vector tables residing in RAM (SRAM / AXI SRAM / ITCM).
        const execSegments = elf.segments.filter((seg) => (seg.flags & 1) !== 0 && seg.size >= 8);
        const ramExec = execSegments.find(
            (seg) =>
                (seg.loadAddr >= 0x20000000 && seg.loadAddr < 0x60000000) ||
                (seg.loadAddr >= 0x00000000 && seg.loadAddr < 0x00040000)
        );
        return ramExec ? ramExec.loadAddr : null;
    } catch {
        return null;
    }
}

function isRamOnlyElf(elfBytes) {
    try {
        const elf = physicalElfSegments(elfBytes, 0);
        if (!elf.segments.length) return false;
        return elf.segments.every((seg) => {
            const start = seg.loadAddr;
            const end = seg.loadAddr + seg.size;
            return (start >= 0x20000000 && end <= 0x40000000) || (start >= 0x00000000 && end <= 0x00040000);
        });
    } catch {
        return false;
    }
}

// Restrict implicit Cortex-M RAM downloads to the SRAM window. Address zero
// may alias internal Flash, even on chips which also provide ITCM.
function validateRamImage(bytes, vector, bootloader) {
    const fail = () => {
        throw deploymentError("deployment.ramImage");
    };
    if (readElf32Header(bytes).machine !== EM_ARM) fail();
    const { segments } = physicalElfSegments(bytes);
    const address = vector ?? inferRamVectorAddress(bytes);
    if (!Number.isSafeInteger(address) || address % 128 !== 0) fail();
    for (const { loadAddr, size } of segments) {
        const end = loadAddr + size;
        if (
            loadAddr < 0x20000000 ||
            end > 0x40000000 ||
            (bootloader && loadAddr < bootloader.end && end > bootloader.address)
        )
            fail();
    }
    const contains = (start, length) => (seg) => seg.loadAddr <= start && start + length <= seg.loadAddr + seg.size;
    const table = segments.find(contains(address, 8));
    if (!table) fail();
    const offset = table.fileOffset + address - table.loadAddr;
    const sp = bytes.readUInt32LE(offset);
    const pc = bytes.readUInt32LE(offset + 4);
    if (
        sp <= 0x20000000 ||
        sp > 0x40000000 ||
        sp % 4 ||
        !(pc & 1) ||
        !segments.some((seg) => seg.flags & 1 && contains(pc - 1, 2)(seg))
    )
        fail();
    return { address, reset: pc - 1, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function mergeExternalSlices(slices, loaderInfo) {
    const sorted = [...slices].sort((a, b) => a.bankOffset - b.bankOffset);
    const merged = [];
    for (const slice of sorted) {
        const prev = merged.at(-1);
        if (prev && prev.bankOffset + prev.data.length === slice.bankOffset) {
            prev.data = Buffer.concat([prev.data, slice.data]);
            prev.end = slice.end;
        } else {
            merged.push({ ...slice });
        }
    }
    /** @type {Set<number>} */
    const eraseSectors = new Set();
    const enriched = merged.map((slice) => {
        const span = sectorSpanForRange(loaderInfo, slice.start, slice.end);
        for (let s = span.firstSector; s <= span.lastSector; s++) eraseSectors.add(s);
        return {
            ...slice,
            ...span,
            sha256: createHash("sha256").update(slice.data).digest("hex")
        };
    });
    // Build coalesced contiguous sector erase runs so shared sectors are erased exactly once.
    const sectorIndices = [...eraseSectors].sort((a, b) => a - b);
    const eraseRuns = [];
    for (const idx of sectorIndices) {
        const last = eraseRuns.at(-1);
        if (last && last.lastSector + 1 === idx) last.lastSector = idx;
        else eraseRuns.push({ firstSector: idx, lastSector: idx });
    }
    return { slices: enriched, eraseRuns };
}

/**
 * @param {string} root
 * @param {any} profile
 * @param {{ includeBootloader?: boolean }} [options]
 */
async function buildDeploymentPlan(root, profile, { includeBootloader = false } = {}) {
    includeBootloader = Boolean(includeBootloader && profile.bootloader?.file);
    let remaining = MAX_ELF_BYTES;
    const bootIssue = internalPartitionIssue(profile.target, profile.bootloader, []);
    if (bootIssue) throw deploymentError(bootIssue.key, bootIssue.params.item);
    const loader = profile.externalLoader
        ? await readStldrFile(root, profile.externalLoader.file, profile.externalLoader.sha256)
        : null;

    // Optional separate symbol ELF (typical when application is BIN/HEX for external flash).
    let symbolsInfo = null;
    if (profile.application.symbols) {
        const symLoaded = await readBoundedFile(root, profile.application.symbols, remaining);
        const symSha = createHash("sha256").update(symLoaded.bytes).digest("hex");
        symbolsInfo = {
            file: profile.application.symbols,
            path: symLoaded.path,
            sha256: symSha,
            mtimeMs: symLoaded.mtimeMs,
            ramOnly: isRamOnlyElf(symLoaded.bytes),
            inferredVectorAddress: inferRamVectorAddress(symLoaded.bytes)
        };
    }

    const appSpec = {
        ...profile.application,
        address:
            profile.application.format === "bin" && profile.application.address === undefined && loader
                ? loader.info.base
                : profile.application.address
    };
    /** @type {any[]} */
    const activeSpecs = [];
    if (includeBootloader && profile.bootloader?.file) {
        activeSpecs.push({
            id: "bootloader",
            role: "bootloader",
            file: profile.bootloader.file,
            format: profile.bootloader.format,
            address: profile.bootloader.format === "bin" ? profile.bootloader.address : undefined,
            offset: profile.bootloader.offset || 0,
            bounds: { start: profile.bootloader.address, end: profile.bootloader.end },
            expectedSha256: profile.bootloader.sha256,
            storage: "internal"
        });
    }
    activeSpecs.push({
        id: "application",
        role: "application",
        file: appSpec.file,
        format: appSpec.format,
        address: appSpec.address,
        offset: appSpec.offset || 0,
        maxSize: appSpec.maxSize,
        storage: profile.mode
    });
    for (const extra of profile.extraImages || []) {
        activeSpecs.push({
            id: extra.id,
            role: "extra",
            file: extra.file,
            format: extra.format,
            address: extra.address,
            offset: extra.offset || 0,
            storage: extra.storage
        });
    }

    const images = [];
    const internalSegments = [];
    const externalSlices = [];
    const allSpans = [];
    const protectedBoot = !includeBootloader && profile.bootloader ? profile.bootloader : null;
    let buildDrift = null;

    for (const spec of activeSpecs) {
        const loaded = await readBoundedFile(root, spec.file, remaining);
        remaining -= loaded.bytes.length;
        const segments = checkedImageSegments(
            loaded.bytes,
            spec,
            MAX_SEGMENTS - internalSegments.length - externalSlices.length
        );

        const sha256 = createHash("sha256").update(loaded.bytes).digest("hex");
        if (spec.expectedSha256 && sha256 !== spec.expectedSha256) {
            throw deploymentError("deployment.changed", spec.file);
        }
        const ranges = [];
        const appMinStart = spec.role === "application" ? Math.min(...segments.map((seg) => seg.loadAddr)) : 0;

        for (const seg of segments) {
            const start = seg.loadAddr;
            const end = start + seg.data.length;
            if (spec.bounds && (start < spec.bounds.start || end > spec.bounds.end)) {
                throw deploymentError("deployment.outside", spec.id);
            }
            if (spec.maxSize !== undefined && end - appMinStart > spec.maxSize) {
                throw deploymentError("deployment.outside", spec.id);
            }
            if (protectedBoot && start < protectedBoot.end && end > protectedBoot.address) {
                throw deploymentError("deployment.bootProtected", spec.file);
            }

            const inExternal =
                spec.storage !== "internal" &&
                Boolean(loader && start >= loader.info.base && end <= loader.info.base + loader.info.size);
            if (spec.storage === "external" && !inExternal) {
                throw deploymentError("deployment.outsideExternal", spec.file);
            }
            if (inExternal) {
                externalSlices.push({
                    start,
                    end,
                    bankOffset: start - loader.info.base,
                    data: seg.data
                });
            } else {
                internalSegments.push({ loadAddr: start, size: seg.data.length, data: seg.data });
            }
            ranges.push([start, end]);
            allSpans.push({ start, end, label: spec.file });
        }

        if (
            spec.role === "application" &&
            symbolsInfo &&
            symbolsInfo.path !== loaded.path &&
            Math.abs(loaded.mtimeMs - symbolsInfo.mtimeMs) > BUILD_DRIFT_MS
        ) {
            buildDrift = {
                deltaSec: Math.round(Math.abs(loaded.mtimeMs - symbolsInfo.mtimeMs) / 1000),
                appFile: spec.file,
                symbolsFile: symbolsInfo.file
            };
        }

        images.push({
            id: spec.id,
            role: spec.role,
            file: spec.file,
            path: loaded.path,
            format: spec.format,
            storage: spec.storage,
            ranges,
            bytes: segments.reduce((sum, seg) => sum + seg.data.length, 0),
            sha256
        });
    }

    assertNoOverlap(allSpans);
    const internalRanges = internalSegments.map((seg) => [seg.loadAddr, seg.loadAddr + seg.size]);
    const issue = internalPartitionIssue(profile.target, profile.bootloader, internalRanges, includeBootloader);
    if (issue) throw deploymentError(issue.key, issue.params.item);
    internalSegments.sort((a, b) => a.loadAddr - b.loadAddr);
    const externalPlan = externalSlices.length && loader ? mergeExternalSlices(externalSlices, loader.info) : null;

    const digestInput = {
        profileId: profile.id,
        mode: profile.mode,
        includeBootloader: Boolean(includeBootloader),
        bootloader: profile.bootloader ? [profile.bootloader.address, profile.bootloader.end] : null,
        loaderSha256: loader?.sha256 || null,
        symbolsSha256: symbolsInfo?.sha256 || null,
        images: images.map((img) => ({ id: img.id, role: img.role, ranges: img.ranges, sha256: img.sha256 }))
    };
    const digest = createHash("sha256").update(JSON.stringify(digestInput)).digest("hex");

    const internalBytes = internalSegments.reduce((sum, seg) => sum + seg.size, 0);
    const externalBytes = externalPlan ? externalPlan.slices.reduce((sum, s) => sum + s.data.length, 0) : 0;

    function verifySourceUnchanged() {
        for (const img of images) {
            let current;
            try {
                current = createHash("sha256").update(fs.readFileSync(img.path)).digest("hex");
            } catch {
                throw deploymentError("deployment.changed", img.file);
            }
            if (current !== img.sha256) throw deploymentError("deployment.changed", img.file);
        }
        if (symbolsInfo && !images.some((img) => img.path === symbolsInfo.path)) {
            const current = createHash("sha256").update(fs.readFileSync(symbolsInfo.path)).digest("hex");
            if (current !== symbolsInfo.sha256) throw deploymentError("deployment.changed", symbolsInfo.file);
        }
        if (loader) {
            let current;
            try {
                current = createHash("sha256").update(fs.readFileSync(loader.path)).digest("hex");
            } catch {
                throw deploymentError("deployment.changed", loader.file);
            }
            if (current !== loader.sha256) throw deploymentError("deployment.changed", loader.file);
        }
    }

    function stage(directory) {
        verifySourceUnchanged();
        let internalElf = null;
        if (internalSegments.length) {
            internalElf = path.join(directory, "deployment-internal.elf");
            let offset = 0;
            const elfSegments = internalSegments.map((seg) => {
                const entry = { loadAddr: seg.loadAddr, size: seg.size, fileOffset: offset };
                offset += seg.size;
                return entry;
            });
            const payload = Buffer.concat(internalSegments.map((seg) => seg.data));
            writeSegmentElf(payload, internalElf, { machine: EM_ARM, segments: elfSegments });
            const readback = fs.readFileSync(internalElf);
            const verified = physicalElfSegments(readback, 0).segments;
            if (
                verified.length !== elfSegments.length ||
                elfSegments.some(
                    (seg, i) =>
                        verified[i].loadAddr !== seg.loadAddr ||
                        verified[i].size !== seg.size ||
                        !internalSegments[i].data.equals(
                            readback.subarray(verified[i].fileOffset, verified[i].fileOffset + seg.size)
                        )
                )
            ) {
                throw deploymentError("deployment.changed");
            }
        }
        let externalStaged = null;
        if (externalPlan && loader) {
            const loaderFile = path.join(directory, "external.stldr");
            fs.writeFileSync(loaderFile, loader.bytes, { flag: "wx", mode: 0o600 });
            const stagedSlices = externalPlan.slices.map((slice, index) => {
                const file = path.join(directory, `external-${index}.bin`);
                fs.writeFileSync(file, slice.data, { flag: "wx", mode: 0o600 });
                return {
                    file,
                    bankOffset: slice.bankOffset,
                    start: slice.start,
                    end: slice.end,
                    size: slice.data.length,
                    sha256: slice.sha256,
                    firstSector: slice.firstSector,
                    lastSector: slice.lastSector,
                    eraseStart: slice.eraseStart,
                    eraseEnd: slice.eraseEnd
                };
            });
            externalStaged = {
                loaderFile,
                loaderSha256: loader.sha256,
                info: loader.info,
                eraseRuns: externalPlan.eraseRuns,
                slices: stagedSlices
            };
        }
        return {
            internalElf,
            internalRanges: internalSegments.map((seg) => [seg.loadAddr, seg.loadAddr + seg.size]),
            protectedBoot: protectedBoot ? [protectedBoot.address, protectedBoot.end] : null,
            external: externalStaged
        };
    }

    return {
        profile,
        includeBootloader: Boolean(includeBootloader),
        protectedBoot: protectedBoot ? [protectedBoot.address, protectedBoot.end] : null,
        loader: loader ? { file: loader.file, sha256: loader.sha256, info: loader.info } : null,
        symbols: symbolsInfo,
        images,
        internalRanges,
        externalEraseRanges: externalPlan ? externalPlan.slices.map((s) => [s.eraseStart, s.eraseEnd]) : [],
        internalBytes,
        externalBytes,
        totalBytes: internalBytes + externalBytes,
        buildDrift,
        digest,
        stage
    };
}

function hexAddr(n) {
    return "0x" + (n >>> 0).toString(16).padStart(8, "0").toUpperCase();
}

// Only use documented layouts for exact targets. A linker region may describe the
// application alone. It cannot tell us the physical Flash capacity or erase size.
function internalPartitionIssue(target, boot, ranges, includeBootloader = false) {
    const chip = /^STM32H750VBT[6x]$/i.test(target) ? "STM32H750VB" : normalizeNativeFlashChip(target);
    const layout = FLASH_LAYOUTS.get(chip);
    if (!layout || !chip.startsWith("STM32")) return null;
    const base = 0x08000000;
    const limit = base + layout.capacity;
    const item = `${chip} · ${hexAddr(base)}–${hexAddr(limit - 1)} (${formatBytesCompact(layout.capacity)})`;
    if (boot && (boot.address < base || boot.end > limit)) {
        return { key: "deployment.bootOutsideFlash", params: { item } };
    }
    if (ranges.some(([start, end]) => start < base || end > limit)) {
        return { key: "deployment.outsideInternal", params: { item } };
    }
    if (!boot || includeBootloader) return null;
    // STM32H750xx CMSIS FLASH_SECTOR_SIZE and STM32CubeF4 FLASH_EraseProgram.
    const sectorEndsKiB =
        chip === "STM32H750VB"
            ? [128]
            : chip === "STM32F407VG"
              ? [16, 32, 48, 64, 128, 256, 384, 512, 640, 768, 896, 1024]
              : [];
    let first = base;
    for (const kib of sectorEndsKiB) {
        const last = base + kib * 1024;
        if (boot.address < last && boot.end > first && ranges.some(([start, end]) => start < last && end > first)) {
            return {
                key: sectorEndsKiB.length === 1 ? "deployment.singleSector" : "deployment.sharedSector",
                params: { item: `${chip} · ${hexAddr(first)}–${hexAddr(last - 1)}` }
            };
        }
        first = last;
    }
    return null;
}

function externalRangeIssue(info, start, end) {
    if (info && (start < info.base || end > info.base + info.size)) {
        return {
            key: "deployment.outsideExternal",
            params: {
                item: `${hexAddr(start)}–${hexAddr(end - 1)} / ${hexAddr(info.base)}–${hexAddr(info.base + info.size - 1)}`
            }
        };
    }
    return null;
}

// ELF code and the initial values of .data often occupy consecutive physical addresses.
// Show the first contiguous conflict without counting gaps as occupied Flash.
function firstOverlapRange(spans) {
    if (!spans.length) return "";
    spans.sort((a, b) => a.start - b.start);
    const first = spans[0].start;
    let end = spans[0].end;
    for (const span of spans) {
        if (span.start > end) break;
        end = Math.max(end, span.end);
    }
    return `${hexAddr(first)}–${hexAddr(end - 1)}`;
}

function formatBytesCompact(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "";
    if (bytes >= 1024 * 1024) {
        const mib = bytes / (1024 * 1024);
        return `${Number.isInteger(mib) ? mib : mib.toFixed(2)} MiB`;
    }
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(bytes % 1024 === 0 ? 0 : 1)} KiB`;
    return `${bytes} B`;
}

function findInternalFlashCapacity(appStart, bootloader, maxSize, linkerRegions) {
    if (Number.isSafeInteger(maxSize) && maxSize > 0) {
        return { start: appStart, end: appStart + maxSize, capacity: maxSize };
    }
    if (!Array.isArray(linkerRegions) || !linkerRegions.length) return null;
    const flashRegions = linkerRegions.filter((r) => {
        const start = Number(r?.start ?? r?.origin);
        const size = Number(r?.size ?? r?.length);
        const end = Number.isSafeInteger(r?.end) ? r.end : start + size;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || size <= 0) return false;
        const kind = String(r?.kind || r?.name || "").toLowerCase();
        const isRam = /ram|sram|dtcm|itcm|ccm/.test(kind) || (start >= 0x20000000 && start < 0x60000000);
        return !isRam && end > start;
    });
    const containing =
        flashRegions.find((r) => {
            const start = Number(r.start ?? r.origin);
            const size = Number(r.size ?? r.length);
            return appStart >= start && appStart < start + size;
        }) || flashRegions[0];
    if (!containing) return null;
    const regStart = Number(containing.start ?? containing.origin);
    const regSize = Number(containing.size ?? containing.length);
    const regEnd = regStart + regSize;
    if (bootloader && regStart <= bootloader.address && regEnd > bootloader.end) {
        return { start: bootloader.end, end: regEnd, capacity: regEnd - bootloader.end };
    }
    return { start: regStart, end: regEnd, capacity: regSize };
}

async function readSegmentsQuiet(root, spec) {
    try {
        const loaded = await readBoundedFile(root, spec.file, MAX_ELF_BYTES);
        const segments = checkedImageSegments(loaded.bytes, spec, MAX_SEGMENTS);
        return { segments, mtimeMs: loaded.mtimeMs, missing: false };
    } catch {
        return { segments: null, mtimeMs: 0, missing: true };
    }
}

// Computes non-throwing storage address ranges and occupancy percentages for sidebar progress bars.
async function inspectProfileStorageUsage(
    root,
    profile,
    loaderInfo = null,
    linkerRegions = [],
    includeBootloader = false
) {
    const bars = [];

    if (profile.bootloader) {
        const boot = profile.bootloader;
        const addressRange = `${hexAddr(boot.address)}–${hexAddr(boot.end - 1)}`;
        if (boot.file) {
            const read = await readSegmentsQuiet(root, {
                file: boot.file,
                format: boot.format,
                address: boot.format === "bin" ? boot.address : undefined,
                offset: boot.offset || 0
            });
            if (read.segments?.length) {
                const usedBytes = read.segments.reduce((sum, s) => sum + s.data.length, 0);
                const outside = read.segments.some(
                    (s) => s.loadAddr < boot.address || s.loadAddr + s.data.length > boot.end
                );
                const percent = Math.round((usedBytes / boot.size) * 1000) / 10;
                bars.push({
                    id: "bootloader",
                    kind: "bootloader",
                    addressRange,
                    usedBytes,
                    capacityBytes: boot.size,
                    percent,
                    usedText: formatBytesCompact(usedBytes),
                    capacityText: formatBytesCompact(boot.size),
                    overflow: outside || usedBytes > boot.size,
                    protectOnly: false,
                    missing: false
                });
            } else {
                bars.push({
                    id: "bootloader",
                    kind: "bootloader",
                    addressRange,
                    usedBytes: null,
                    capacityBytes: boot.size,
                    percent: null,
                    usedText: "",
                    capacityText: formatBytesCompact(boot.size),
                    overflow: false,
                    protectOnly: false,
                    missing: true
                });
            }
        } else {
            bars.push({
                id: "bootloader",
                kind: "bootloader",
                addressRange,
                usedBytes: null,
                capacityBytes: boot.size,
                percent: null,
                usedText: "",
                capacityText: formatBytesCompact(boot.size),
                overflow: false,
                protectOnly: true,
                missing: false
            });
        }
    }

    const appSpec = {
        ...profile.application,
        address:
            profile.application.format === "bin" && profile.application.address === undefined && loaderInfo
                ? loaderInfo.base
                : profile.application.address
    };
    const appRead = await readSegmentsQuiet(root, appSpec);
    const extraReads = [];
    for (const extra of profile.extraImages || []) {
        extraReads.push({ spec: extra, read: await readSegmentsQuiet(root, extra) });
    }

    let internalUsed = 0;
    let internalMin = Infinity;
    let internalMax = 0;
    const overlaps = [];
    let externalUsed = 0;
    let externalIssue = null;
    const internalRanges = [];
    let hasAppData = Boolean(appRead.segments?.length);

    const allReads = [{ spec: { storage: profile.mode }, read: appRead }, ...extraReads];
    for (const { spec, read } of allReads) {
        if (!read.segments?.length) continue;
        for (const seg of read.segments) {
            const start = seg.loadAddr;
            const end = start + seg.data.length;
            if (
                overlaps.length < MAX_SEGMENTS &&
                profile.bootloader &&
                start < profile.bootloader.end &&
                end > profile.bootloader.address
            ) {
                overlaps.push({
                    start: Math.max(start, profile.bootloader.address),
                    end: Math.min(end, profile.bootloader.end)
                });
            }
            const inExternal =
                spec.storage !== "internal" &&
                Boolean(loaderInfo && start >= loaderInfo.base && end <= loaderInfo.base + loaderInfo.size);
            if (spec.storage === "external" && !inExternal) {
                externalIssue ||= externalRangeIssue(loaderInfo, start, end);
                externalUsed += seg.data.length;
            } else if (inExternal) {
                externalUsed += seg.data.length;
            } else {
                internalRanges.push([start, end]);
                internalUsed += seg.data.length;
                if (start < internalMin) internalMin = start;
                if (end > internalMax) internalMax = end;
            }
        }
    }

    const bootOverlap = firstOverlapRange(overlaps);
    const partitionIssue =
        externalIssue || internalPartitionIssue(profile.target, profile.bootloader, internalRanges, includeBootloader);
    if (profile.mode === "external" && loaderInfo) {
        const capacityBytes = loaderInfo.size;
        const usedBytes = hasAppData ? externalUsed : null;
        const percent =
            usedBytes !== null && capacityBytes > 0 ? Math.round((usedBytes / capacityBytes) * 1000) / 10 : null;
        bars.push({
            id: "externalFlash",
            kind: "external",
            addressRange: `${hexAddr(loaderInfo.base)}–${hexAddr(loaderInfo.end - 1)}`,
            usedBytes,
            capacityBytes,
            percent,
            usedText: usedBytes !== null ? formatBytesCompact(usedBytes) : "",
            capacityText: formatBytesCompact(capacityBytes),
            bootOverlap,
            partitionIssue,
            overflow: Boolean(bootOverlap || partitionIssue) || (usedBytes !== null && usedBytes > capacityBytes),
            protectOnly: false,
            missing: !hasAppData
        });
    } else if (profile.mode === "internal") {
        const appStart = Number.isFinite(internalMin)
            ? internalMin
            : profile.bootloader
              ? profile.bootloader.end
              : 0x08000000;
        const capInfo = findInternalFlashCapacity(
            appStart,
            profile.bootloader,
            profile.application.maxSize,
            linkerRegions
        );
        const usedBytes = hasAppData ? internalUsed : null;
        const capacityBytes = capInfo?.capacity || null;
        const percent =
            usedBytes !== null && capacityBytes ? Math.round((usedBytes / capacityBytes) * 1000) / 10 : null;
        const rangeStart = capInfo ? capInfo.start : appStart;
        const rangeEnd = capInfo ? capInfo.end : internalMax > appStart ? internalMax : appStart + 1;
        bars.push({
            id: "internalApp",
            kind: "internal",
            addressRange: `${hexAddr(rangeStart)}–${hexAddr(rangeEnd - 1)}`,
            usedBytes,
            capacityBytes,
            percent,
            usedText: usedBytes !== null ? formatBytesCompact(usedBytes) : "",
            capacityText: capacityBytes ? formatBytesCompact(capacityBytes) : "",
            bootOverlap,
            partitionIssue,
            overflow:
                Boolean(bootOverlap || partitionIssue) ||
                (usedBytes !== null && capacityBytes !== null && usedBytes > capacityBytes),
            protectOnly: false,
            missing: !hasAppData
        });
    }

    return bars;
}

module.exports = {
    internalPartitionIssue,
    externalRangeIssue,
    firstOverlapRange,
    readImageRanges,
    decodeIntelHex,
    extractImageSegments,
    inferRamVectorAddress,
    validateRamImage,
    isRamOnlyElf,
    buildDeploymentPlan,
    inspectProfileStorageUsage
};
