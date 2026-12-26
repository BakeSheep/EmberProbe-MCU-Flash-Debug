"use strict";

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { buildStldrFixture, writeLoadableElf } = require("./helpers/stldr-fixture");
const {
    loadDeploymentConfig,
    normalizeProfile,
    normalizeSha256,
    normalizeUid,
    parseAddress,
    assertRelativePath
} = require("../src/deployment/schema");
const {
    inspectStldrBuffer,
    readStldrFile,
    sectorSpanForRange,
    formatSectorSummary
} = require("../src/deployment/stldr");
const {
    decodeIntelHex,
    buildDeploymentPlan,
    inferRamVectorAddress,
    isRamOnlyElf,
    inspectProfileStorageUsage
} = require("../src/deployment/imageStaging");

function makeIntelHex(baseAddr, bytes) {
    const line = (type, addr, payload) => {
        const rec = [payload.length, (addr >> 8) & 0xff, addr & 0xff, type, ...payload];
        const sum = -rec.reduce((a, b) => a + b, 0) & 0xff;
        return (
            ":" +
            rec
                .concat(sum)
                .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
                .join("")
        );
    };
    const high = (baseAddr >>> 16) & 0xffff;
    const low = baseAddr & 0xffff;
    return [line(4, 0, [(high >> 8) & 0xff, high & 0xff]), line(0, low, [...bytes]), ":00000001FF"].join("\n") + "\n";
}

function sha256(buf) {
    return crypto.createHash("sha256").update(buf).digest("hex");
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-dep-schema-"));
    try {
        scenario("Fault-tolerant SHA-256, UID, and address normalization", () => {
            const sampleHash = "ABCDEF0123456789".repeat(4);
            assert.strictEqual(normalizeSha256(sampleHash), sampleHash.toLowerCase());
            assert.throws(
                () => normalizeSha256("not-a-hash"),
                (err) => err.i18nKey === "deployment.loaderHash"
            );

            assert.strictEqual(normalizeUid("0x33002D00 08513932-38343036"), "33002D000851393238343036");
            assert.throws(
                () => normalizeUid(""),
                (err) => err.i18nKey === "deployment.uidInvalid"
            );
            assert.throws(
                () => normalizeUid("12345"),
                (err) => err.i18nKey === "deployment.uidInvalid"
            );
            assert.throws(
                () => normalizeUid("0".repeat(24)),
                (err) => err.i18nKey === "deployment.uidInvalid"
            );

            assert.strictEqual(parseAddress("0x08010000"), 0x08010000);
            assert.strictEqual(parseAddress(65536), 65536);
            assert.throws(
                () => parseAddress("0x100000000"),
                (err) => err.i18nKey === "deployment.address"
            );
            assert.throws(
                () => parseAddress(-1),
                (err) => err.i18nKey === "deployment.address"
            );
        });

        scenario(
            "Generic .stldr parser handles arbitrary bases, non-uniform sectors, relocatable & no-Read loaders",
            () => {
                // Non-uniform multi-group sector layout (e.g. QSPI / NOR Flash with boot + main sectors)
                const multiBuf = buildStldrFixture({
                    name: "MX25L256_OSPI",
                    base: 0x70000000,
                    pageSize: 512,
                    relocatable: true,
                    read: false,
                    massErase: true,
                    sectors: [
                        { count: 8, size: 4096 },
                        { count: 1, size: 32768 },
                        { count: 15, size: 65536 }
                    ]
                });
                const info = inspectStldrBuffer(multiBuf, "mx25l256.stldr");
                assert.strictEqual(info.name, "MX25L256_OSPI");
                assert.strictEqual(info.base, 0x70000000);
                assert.strictEqual(info.size, 8 * 4096 + 32768 + 15 * 65536);
                assert.strictEqual(info.pageSize, 512);
                assert.strictEqual(info.relocatable, true);
                assert.strictEqual(info.hasRead, false);
                assert.strictEqual(info.hasMassErase, true);
                assert.strictEqual(info.sectors.length, 3);
                assert.strictEqual(info.totalSectors, 24);
                assert.ok(formatSectorSummary(info).includes("4 KiB × 8"));

                // Span crossing group 0 (sector 7 @ +0x7000..+0x7FFF) into group 1 (sector 8 @ +0x8000..+0xFFFF)
                // and into group 2 (sector 9 @ +0x10000..+0x1FFFF).
                const span = sectorSpanForRange(info, 0x70007800, 0x70010100);
                assert.strictEqual(span.firstSector, 7);
                assert.strictEqual(span.lastSector, 9);
                assert.strictEqual(span.eraseStart, 0x70007000);
                assert.strictEqual(span.eraseEnd, 0x70020000);

                // Missing required Init symbol is rejected.
                const badBuf = buildStldrFixture({ omitSymbols: ["Init"] });
                assert.throws(() => inspectStldrBuffer(badBuf), /Missing mandatory loader functions/);
            }
        );

        await scenario("Workspace path boundary rejects absolute paths and parent traversal", () => {
            assert.throws(
                () => assertRelativePath("../outside.elf"),
                (err) => err.i18nKey === "deployment.path"
            );
            assert.throws(
                () => assertRelativePath(path.join(tmp, "abs.elf")),
                (err) => err.i18nKey === "deployment.path"
            );
        });

        await scenario(
            "Offline partition checks distinguish capacity, shared sectors and actual byte overlap",
            async () => {
                const raw = {
                    id: "sector",
                    target: "STM32H750VB",
                    bootloader: { address: 0x08000000, size: 65536, file: "boot.bin" },
                    application: { file: "app.bin", address: 0x08010000 }
                };
                fs.writeFileSync(path.join(tmp, "boot.bin"), Buffer.alloc(16));
                fs.writeFileSync(path.join(tmp, "app.bin"), Buffer.alloc(32));
                const profile = normalizeProfile(raw);
                const bar = async (include = false) =>
                    (await inspectProfileStorageUsage(tmp, profile, null, [], include))[1];
                assert.strictEqual((await bar()).bootOverlap, "");
                assert.strictEqual((await bar()).partitionIssue.key, "deployment.singleSector");
                await assert.rejects(buildDeploymentPlan(tmp, profile), { i18nKey: "deployment.singleSector" });
                assert.strictEqual((await bar(true)).partitionIssue, null);
                assert.strictEqual(
                    (await buildDeploymentPlan(tmp, profile, { includeBootloader: true })).images.length,
                    2
                );
                const protectOnly = normalizeProfile({ ...raw, bootloader: { address: 0x08000000, size: 65536 } });
                await assert.rejects(buildDeploymentPlan(tmp, protectOnly, { includeBootloader: true }), {
                    i18nKey: "deployment.singleSector"
                });
                const oversized = normalizeProfile({ ...raw, bootloader: { ...raw.bootloader, size: 262144 } });
                await assert.rejects(buildDeploymentPlan(tmp, oversized, { includeBootloader: true }), {
                    i18nKey: "deployment.bootOutsideFlash"
                });
                const outside = normalizeProfile({ ...raw, application: { file: "app.bin", address: 0x0801fff0 } });
                await assert.rejects(buildDeploymentPlan(tmp, outside), { i18nKey: "deployment.outsideInternal" });
                const f4 = { ...raw, target: "STM32F407VGTx" };
                await buildDeploymentPlan(tmp, normalizeProfile(f4));
                await assert.rejects(
                    buildDeploymentPlan(
                        tmp,
                        normalizeProfile({
                            ...f4,
                            bootloader: { ...raw.bootloader, size: 0x11000 },
                            application: { file: "app.bin", address: 0x08011000 }
                        })
                    ),
                    { i18nKey: "deployment.sharedSector" }
                );
                await buildDeploymentPlan(tmp, normalizeProfile({ ...raw, target: "stm32h7x.cfg" }));
            }
        );

        await scenario("Bootloader notice merges adjacent ELF loads and stops at the first gap", async () => {
            const profile = normalizeProfile({
                id: "internal-app",
                bootloader: { address: 0x08000000, size: 0x10000 },
                application: { file: "rtt.elf" }
            });
            writeLoadableElf(path.join(tmp, "rtt.elf"), [
                { address: 0x08000000, data: Buffer.alloc(0x508c) },
                { address: 0x0800508c, data: Buffer.alloc(0x64) },
                { address: 0x08006000, data: Buffer.alloc(0x20) }
            ]);
            const bars = await inspectProfileStorageUsage(tmp, profile);
            assert.strictEqual(bars.find((item) => item.id === "internalApp").bootOverlap, "0x08000000–0x080050EF");
            await assert.rejects(buildDeploymentPlan(tmp, profile), { i18nKey: "deployment.bootProtected" });
        });

        await scenario(
            "Schema v1 validation, Intel HEX decoding, internal bootloader protection & staging",
            async () => {
                const ws = path.join(tmp, "ws-internal");
                fs.mkdirSync(path.join(ws, ".vscode"), { recursive: true });
                fs.mkdirSync(path.join(ws, "build"), { recursive: true });

                const bootPath = path.join(ws, "build", "boot.elf");
                const appHexPath = path.join(ws, "build", "app.hex");
                const appSymPath = path.join(ws, "build", "app.elf");
                writeLoadableElf(bootPath, [{ address: 0x08000000, data: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]) }]);
                fs.writeFileSync(appHexPath, makeIntelHex(0x08010000, [0xaa, 0xbb, 0xcc, 0xdd]));
                writeLoadableElf(appSymPath, [{ address: 0x08010000, data: Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]) }]);

                // Set distinct mtimes (>120s apart) to verify buildDrift detection.
                const now = Date.now() / 1000;
                fs.utimesSync(appHexPath, now - 300, now - 300);
                fs.utimesSync(appSymPath, now, now);

                const hexSegs = decodeIntelHex(fs.readFileSync(appHexPath), 0);
                assert.strictEqual(hexSegs.length, 1);
                assert.strictEqual(hexSegs[0].loadAddr, 0x08010000);
                assert.deepStrictEqual(hexSegs[0].data, Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]));

                // Multi-record Intel HEX: contiguous records merge into one segment; disjoint records stay separate; overlapping throws.
                const hexLine = (type, addr, payload) => {
                    const rec = [payload.length, (addr >> 8) & 0xff, addr & 0xff, type, ...payload];
                    const sum = -rec.reduce((a, b) => a + b, 0) & 0xff;
                    return (
                        ":" +
                        rec
                            .concat(sum)
                            .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
                            .join("")
                    );
                };
                const multiHex = Buffer.from(
                    [
                        hexLine(4, 0, [0x08, 0x01]),
                        hexLine(0, 0x0000, [0x10, 0x11, 0x12, 0x13]),
                        hexLine(0, 0x0004, [0x14, 0x15, 0x16, 0x17]),
                        hexLine(0, 0x0100, [0x20, 0x21]),
                        ":00000001FF"
                    ].join("\n") + "\n"
                );
                const multiSegs = decodeIntelHex(multiHex, 0);
                assert.strictEqual(multiSegs.length, 2);
                assert.strictEqual(multiSegs[0].loadAddr, 0x08010000);
                assert.deepStrictEqual(
                    multiSegs[0].data,
                    Buffer.from([0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17])
                );
                assert.strictEqual(multiSegs[1].loadAddr, 0x08010100);
                assert.deepStrictEqual(multiSegs[1].data, Buffer.from([0x20, 0x21]));

                const overlapHex = Buffer.from(
                    [
                        hexLine(4, 0, [0x08, 0x01]),
                        hexLine(0, 0x0000, [0x10, 0x11, 0x12, 0x13]),
                        hexLine(0, 0x0002, [0xaa, 0xbb]),
                        ":00000001FF"
                    ].join("\n") + "\n"
                );
                assert.throws(() => decodeIntelHex(overlapHex, 0), /overlapping records/);

                fs.writeFileSync(
                    path.join(ws, ".vscode", "emberprobe.json"),
                    JSON.stringify({
                        schemaVersion: 1,
                        profiles: [
                            {
                                id: "f4-dual",
                                name: "Internal Dual",
                                mode: "internal",
                                bootloader: { file: "build/boot.elf", address: "0x08000000", size: "0x10000" },
                                application: { file: "build/app.hex", symbols: "build/app.elf" },
                                debug: { strategy: "deployThenReset" }
                            }
                        ]
                    })
                );

                const loaded = await loadDeploymentConfig(ws);
                assert.strictEqual(loaded.profiles.length, 1);
                const profile = loaded.profiles[0];

                // Default: app-only excludes bootloader and preserves protectedBoot range.
                const appOnly = await buildDeploymentPlan(ws, profile, { includeBootloader: false });
                assert.deepStrictEqual(appOnly.protectedBoot, [0x08000000, 0x08010000]);
                assert.strictEqual(appOnly.images.length, 1);
                assert.strictEqual(appOnly.images[0].role, "application");
                assert.ok(appOnly.buildDrift && appOnly.buildDrift.deltaSec >= 250);
                assert.strictEqual(appOnly.symbols.file, "build/app.elf");

                // Include bootloader: stages both boot and app into one internal ELF.
                const full = await buildDeploymentPlan(ws, profile, { includeBootloader: true });
                assert.strictEqual(full.protectedBoot, null);
                assert.strictEqual(full.images.length, 2);
                const stageDir = path.join(tmp, "stage-full");
                fs.mkdirSync(stageDir, { recursive: true });
                const staged = await full.stage(stageDir);
                assert.ok(staged.internalElf && fs.existsSync(staged.internalElf));
                assert.strictEqual(staged.internalRanges.length, 2);
                assert.strictEqual(staged.external, null);

                // TOCTOU check: mutating a file after plan creation causes stage() to reject.
                fs.writeFileSync(appHexPath, makeIntelHex(0x08010000, [0x11, 0x22, 0x33, 0x44]));
                const stageDir2 = path.join(tmp, "stage-full-2");
                fs.mkdirSync(stageDir2, { recursive: true });
                await assert.rejects(
                    async () => full.stage(stageDir2),
                    (err) => err.i18nKey === "deployment.changed"
                );

                // Report the actual intersection separately from a partition capacity warning.
                const bar = async () =>
                    (await inspectProfileStorageUsage(ws, profile)).find((item) => item.id === "internalApp");
                assert.strictEqual((await bar()).bootOverlap, "");
                fs.writeFileSync(appHexPath, makeIntelHex(0x0800fffe, [1, 2, 3, 4]));
                assert.strictEqual((await bar()).bootOverlap, "0x0800FFFE–0x0800FFFF");

                // Application overlapping protected bootloader region is rejected cleanly.
                fs.writeFileSync(appHexPath, makeIntelHex(0x08008000, [0xde, 0xad, 0xbe, 0xef]));
                await assert.rejects(
                    () => buildDeploymentPlan(ws, profile, { includeBootloader: false }),
                    (err) => err.i18nKey === "deployment.bootProtected"
                );
            }
        );

        await scenario(
            "Hybrid external .stldr + internal Bootloader stages both internal ELF and external BIN slices",
            async () => {
                const ws = path.join(tmp, "ws-external");
                fs.mkdirSync(path.join(ws, ".vscode"), { recursive: true });
                fs.mkdirSync(path.join(ws, "build"), { recursive: true });

                const loaderBuf = buildStldrFixture({
                    name: "W25Q128_ANY",
                    base: 0x90000000,
                    sectors: [
                        { count: 16, size: 4096 },
                        { count: 255, size: 65536 }
                    ]
                });
                const loaderSha = sha256(loaderBuf);
                fs.writeFileSync(path.join(ws, "w25q.stldr"), loaderBuf);
                writeLoadableElf(path.join(ws, "build", "boot.elf"), [
                    { address: 0x08000000, data: Buffer.from([0x01, 0x02, 0x03, 0x04]) }
                ]);
                // Application ELF has two external segments + an extra asset BIN at 0x90020000.
                writeLoadableElf(path.join(ws, "build", "app.elf"), [
                    { address: 0x90000000, data: Buffer.from([0x10, 0x11, 0x12, 0x13]) },
                    { address: 0x90000004, data: Buffer.from([0x14, 0x15, 0x16, 0x17]) }
                ]);
                fs.writeFileSync(path.join(ws, "build", "assets.bin"), Buffer.from([0xfe, 0xed, 0xfa, 0xce]));

                // Uppercase SHA-256 (e.g. from Windows Get-FileHash) must be accepted.
                const readRes = await readStldrFile(ws, "w25q.stldr", loaderSha.toUpperCase());
                assert.strictEqual(readRes.sha256, loaderSha);

                fs.writeFileSync(
                    path.join(ws, ".vscode", "emberprobe.json"),
                    JSON.stringify({
                        schemaVersion: 1,
                        profiles: [
                            {
                                id: "ext-hybrid",
                                name: "Hybrid QSPI",
                                mode: "external",
                                externalLoader: { file: "w25q.stldr", sha256: loaderSha.toUpperCase() },
                                bootloader: { file: "build/boot.elf", address: "0x08000000", size: "0x20000" },
                                application: { file: "build/app.elf" },
                                extraImages: [{ name: "assets", file: "build/assets.bin", address: "0x90020000" }]
                            }
                        ]
                    })
                );

                const loaded = await loadDeploymentConfig(ws);
                const profile = loaded.profiles[0];

                // App-only external: internalElf is null, external slices merged (0x90000000..+8 and 0x90020000..+4).
                const extOnly = await buildDeploymentPlan(ws, profile, { includeBootloader: false });
                assert.strictEqual(extOnly.internalBytes, 0);
                assert.strictEqual(extOnly.externalBytes, 12);
                const dir1 = path.join(tmp, "stage-ext1");
                fs.mkdirSync(dir1, { recursive: true });
                const staged1 = await extOnly.stage(dir1);
                assert.strictEqual(staged1.internalElf, null);
                assert.strictEqual(staged1.external.slices.length, 2);
                assert.strictEqual(staged1.external.slices[0].bankOffset, 0);
                assert.strictEqual(staged1.external.slices[0].size, 8);
                assert.strictEqual(staged1.external.slices[1].bankOffset, 0x20000);
                assert.strictEqual(staged1.external.eraseRuns.length, 2);

                // Hybrid (includeBootloader: true): BOTH internalElf AND external slices staged together!
                const hybrid = await buildDeploymentPlan(ws, profile, { includeBootloader: true });
                const dir2 = path.join(tmp, "stage-ext2");
                fs.mkdirSync(dir2, { recursive: true });
                const staged2 = await hybrid.stage(dir2);
                assert.ok(staged2.internalElf && fs.existsSync(staged2.internalElf));
                assert.deepStrictEqual(staged2.internalRanges, [[0x08000000, 0x08000004]]);
                assert.ok(staged2.external && staged2.external.slices.length === 2);
            }
        );

        scenario("RAM vector inference and RAM-only ELF detection", () => {
            const ramElfPath = path.join(tmp, "ram_app.elf");
            writeLoadableElf(ramElfPath, [{ address: 0x24000000, data: Buffer.alloc(64, 0x55) }]);
            const ramBytes = fs.readFileSync(ramElfPath);
            assert.strictEqual(inferRamVectorAddress(ramBytes), 0x24000000);
            assert.strictEqual(isRamOnlyElf(ramBytes), true);

            const flashElfPath = path.join(tmp, "flash_app.elf");
            writeLoadableElf(flashElfPath, [{ address: 0x08000000, data: Buffer.alloc(64, 0x55) }]);
            const flashBytes = fs.readFileSync(flashElfPath);
            assert.strictEqual(inferRamVectorAddress(flashBytes), null);
            assert.strictEqual(isRamOnlyElf(flashBytes), false);
        });

        await scenario(
            "inspectProfileStorageUsage computes internal/external ranges, percentages, overflow, and missing fallback",
            async () => {
                const ws = path.join(tmp, "ws-usage");
                fs.mkdirSync(path.join(ws, "build"), { recursive: true });
                writeLoadableElf(path.join(ws, "build", "boot.elf"), [
                    { address: 0x08000000, data: Buffer.alloc(32768, 0xaa) }
                ]);
                writeLoadableElf(path.join(ws, "build", "app.elf"), [
                    { address: 0x08010000, data: Buffer.alloc(131072, 0xbb) }
                ]);
                const internalProfile = {
                    id: "int-usage",
                    name: "Internal Usage",
                    mode: "internal",
                    bootloader: {
                        file: "build/boot.elf",
                        format: "elf",
                        address: 0x08000000,
                        size: 0x10000,
                        end: 0x08010000
                    },
                    application: { file: "build/app.elf", format: "elf" },
                    extraImages: []
                };
                const linkerRegions = [
                    { name: "RAM", start: 0x20000000, size: 0x20000 },
                    { name: "FLASH", start: 0x08000000, size: 0x100000 }
                ];
                const intBars = await inspectProfileStorageUsage(ws, internalProfile, null, linkerRegions);
                assert.strictEqual(intBars.length, 2);
                assert.strictEqual(intBars[0].id, "bootloader");
                assert.strictEqual(intBars[0].addressRange, "0x08000000–0x0800FFFF");
                assert.strictEqual(intBars[0].percent, 50);
                assert.strictEqual(intBars[0].usedText, "32 KiB");
                assert.strictEqual(intBars[0].capacityText, "64 KiB");
                assert.strictEqual(intBars[0].overflow, false);

                assert.strictEqual(intBars[1].id, "internalApp");
                assert.strictEqual(intBars[1].addressRange, "0x08010000–0x080FFFFF");
                assert.strictEqual(intBars[1].capacityBytes, 0x100000 - 0x10000);
                assert.strictEqual(intBars[1].percent, Math.round((131072 / (0x100000 - 0x10000)) * 1000) / 10);
                assert.strictEqual(intBars[1].usedText, "128 KiB");
                assert.strictEqual(intBars[1].capacityText, "960 KiB");
                assert.strictEqual(intBars[1].overflow, false);

                // Explicit application maxSize overrides linker region and flags overflow when exceeded.
                const overProfile = {
                    ...internalProfile,
                    bootloader: { address: 0x08000000, size: 0x10000, end: 0x08010000 },
                    application: { file: "build/app.elf", format: "elf", maxSize: 0x10000 }
                };
                const overBars = await inspectProfileStorageUsage(ws, overProfile, null, linkerRegions);
                assert.strictEqual(overBars[0].protectOnly, true);
                assert.strictEqual(overBars[0].percent, null);
                assert.strictEqual(overBars[1].overflow, true);
                assert.strictEqual(overBars[1].percent, 200);

                // External .stldr Flash bar computes exact percentage and handles missing application image gracefully.
                writeLoadableElf(path.join(ws, "build", "ext.elf"), [
                    { address: 0x70000000, data: Buffer.alloc(1024 * 1024, 0xcc) }
                ]);
                const loaderInfo = { base: 0x70000000, size: 16 * 1024 * 1024, end: 0x71000000 };
                const extProfile = {
                    id: "ext-usage",
                    name: "Ext OSPI",
                    mode: "external",
                    bootloader: internalProfile.bootloader,
                    application: { file: "build/ext.elf", format: "elf" },
                    extraImages: []
                };
                const extBars = await inspectProfileStorageUsage(ws, extProfile, loaderInfo, []);
                assert.strictEqual(extBars.length, 2);
                assert.strictEqual(extBars[1].id, "externalFlash");
                assert.strictEqual(extBars[1].addressRange, "0x70000000–0x70FFFFFF");
                assert.strictEqual(extBars[1].percent, 6.3);
                assert.strictEqual(extBars[1].usedText, "1 MiB");
                assert.strictEqual(extBars[1].capacityText, "16 MiB");
                assert.strictEqual(extBars[1].overflow, false);

                const missingBars = await inspectProfileStorageUsage(
                    ws,
                    { ...extProfile, application: { file: "build/does-not-exist.elf", format: "elf" } },
                    loaderInfo,
                    []
                );
                assert.strictEqual(missingBars[1].missing, true);
                assert.strictEqual(missingBars[1].percent, null);
            }
        );

        console.log("deployment-schema-stldr tests passed");
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
