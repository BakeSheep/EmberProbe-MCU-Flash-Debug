"use strict";

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { scenario } = require("./helpers/scenario");
const { buildStldrFixture, writeLoadableElf } = require("./helpers/stldr-fixture");
const { loadDeploymentConfig, normalizeProfile, assertRelativePath } = require("../src/deployment/schema");
const { readStldrFile } = require("../src/deployment/stldr");
const { decodeIntelHex, buildDeploymentPlan, inspectProfileStorageUsage } = require("../src/deployment/imageStaging");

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

        console.log("deployment-schema-stldr tests passed");
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
