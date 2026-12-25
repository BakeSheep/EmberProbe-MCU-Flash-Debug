"use strict";
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { scenario } = require("./helpers/scenario");
const { buildElf32 } = require("./helpers/elf-fixture");
const { loadProfiles, buildPlan } = require("../src/services/deploymentPlan");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "ember-plan-"));
const root = path.join(base, "project");
const write = (file, data) => fs.writeFileSync(path.join(root, file), data);
const spec = {
    id: "demo",
    partitions: [
        { id: "boot", kind: "flash", role: "bootloader", address: 0, size: 256 },
        { id: "app", kind: "flash", role: "application", address: "0x100", size: 256 }
    ],
    images: [
        { id: "loader", role: "bootloader", partition: "boot", file: "boot.bin", address: 0 },
        { id: "main", role: "application", partition: "app", file: "main.elf" },
        { id: "extra", role: "application", partition: "app", file: "extra.hex", offset: "0x104" }
    ]
};
async function profile(p = spec) {
    write("emberprobe.json", JSON.stringify({ schemaVersion: 1, profiles: [p] }));
    return (await loadProfiles(root, "emberprobe.json"))[0];
}
async function run() {
    fs.mkdirSync(root);
    write("main.elf", buildElf32({ programHeaders: [{ paddr: 256, vaddr: 0x20000000, filesz: 4 }] }));
    write("extra.hex", ":0400000001020304F2\n:00000001FF\n");
    await scenario("Application plans exclude the boot file and preserve adjacent ELF and HEX spans", async () => {
        const config = await profile();
        const plan = await buildPlan(root, config);
        assert.deepStrictEqual(
            plan.images.map((i) => i.ranges),
            [[[256, 260]], [[260, 264]]]
        );
        assert.strictEqual(plan.digest, (await buildPlan(root, config)).digest);
        write("boot.bin", "first");
        const full = await buildPlan(root, config, true);
        assert.deepStrictEqual(full.images[0].ranges, [[0, 5]]);
        write("boot.bin", "other");
        assert.notStrictEqual(full.digest, (await buildPlan(root, config, true)).digest);
        assert.strictEqual(plan.digest, (await buildPlan(root, config)).digest);
    });
    await scenario(
        "Reject invalid IDs, ambiguous roles, unsafe ranges, missing BIN address and unknown options",
        async () => {
            for (const change of [
                (p) => (p.images[0].id = "main"),
                (p) => (p.images[0].partition = "app"),
                (p) => (p.partitions[1].address = 255),
                (p) => (p.partitions[1].address = 0xffffffff),
                (p) => delete p.images[0].address,
                (p) => (p.images[0].file = "../boot.bin"),
                (p) => (p.images[0].address = "123z"),
                (p) => (p.images[0].format = "elf"),
                (p) => (p.loader = "auto"),
                (p) => (p.images[0].offset = 0),
                (p) => (p.images[1].address = 32),
                (p) => (p.images = [])
            ]) {
                const p = structuredClone(spec);
                change(p);
                await assert.rejects(profile(p), /deployment\./);
            }
            for (const [offset, reason] of [
                [255, /deployment.outside/],
                [257, /deployment.overlap/],
                [512, /deployment.outside/]
            ]) {
                const p = structuredClone(spec);
                p.images[2].offset = offset;
                await assert.rejects(buildPlan(root, await profile(p)), reason);
            }
        }
    );
    await scenario("Board mapping binds one BIN to a bounded loader and distinguishes RAM symbols", async () => {
        const { stldrFixture } = require("./helpers/stldr-fixture");
        const { createHash } = require("crypto");
        const loader = stldrFixture();
        const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
        write("fixture.stldr", loader);
        write("app.bin", "app");
        const ramElf = buildElf32({
            programHeaders: [
                { vaddr: 0x20000000, filesz: 4 },
                { vaddr: 0x24000000, filesz: 4 }
            ]
        });
        write("app.elf", ramElf);
        const ext = {
            id: "external",
            target: "STM32H750VB",
            externalLoader: {
                file: "fixture.stldr",
                sha256: digest(loader),
                layout: "STM32H750VB-W25Q128-QSPI2",
                board: "dev",
                symbols: "app.elf"
            },
            partitions: [
                { id: "boot", kind: "flash", role: "bootloader", address: 0x08000000, size: 131072 },
                { id: "app", kind: "flash", role: "application", address: 0x90000000, size: 8192 }
            ],
            images: [{ id: "app", file: "app.bin", role: "application", partition: "app", address: 0x90000000 }]
        };
        const parsed = await profile(ext);
        const plan = await buildPlan(root, parsed);
        assert.equal(plan.storage.applicationBytes, 8192);
        write("app.elf", buildElf32({ programHeaders: [{ vaddr: 0x08000000, filesz: 4 }] }));
        await assert.rejects(buildPlan(root, parsed), /deployment.ramElf/);
        write("app.elf", ramElf);
        assert.equal(plan.storage.sector, 4096);
        assert.deepStrictEqual(plan.images[0].ranges, [[0x90000000, 0x90000003]]);
        for (const change of [
            (p) => (p.target = "other"),
            (p) => (p.externalLoader.board = ""),
            (p) => (p.externalLoader.layout = "auto"),
            (p) => (p.externalLoader.symbols = "../app.elf"),
            (p) => (p.partitions[1].size = 4097),
            (p) => p.images[0].address++,
            (p) => (p.images[0].file = "main.elf"),
            (p) => (p.partitions[1].size = 0x2000000),
            (p) => (p.externalLoader.file = "../firmware.stldr")
        ]) {
            const copy = structuredClone(ext);
            change(copy);
            await assert.rejects(async () => buildPlan(root, await profile(copy)), /deployment\./);
        }
        for (const bytes of [
            stldrFixture({ read: false }),
            stldrFixture({ start: 0x20000004 }),
            stldrFixture({ count: 1 }),
            stldrFixture({ sector: 512 }),
            Buffer.from("bad")
        ]) {
            write("fixture.stldr", bytes);
            await assert.rejects(buildPlan(root, parsed), /deployment.loaderHash/);
            ext.externalLoader.sha256 = digest(bytes);
            await assert.rejects(buildPlan(root, await profile(ext)), /deployment.(layout|loaderFormat)/);
        }
    });
    await scenario("Reject malformed records, escaping links, oversized files and overflowing BIN", async () => {
        const plan = (file, address = 0) => buildPlan(root, { images: [{ file, id: "one", address }] });
        write("extra.hex", ":0400000001020304F3\n:00000001FF\n");
        await assert.rejects(buildPlan(root, await profile()), /deployment.parse/);
        await assert.rejects(plan("boot.bin", 0xffffffff), /deployment.parse/);
        write("empty.bin", "");
        await assert.rejects(plan("empty.bin"), /deployment.size/);
        write("emberprobe.json", " ".repeat(131073));
        await assert.rejects(loadProfiles(root, "emberprobe.json"), /deployment.size/);
        fs.symlinkSync(base, path.join(root, "outside"), "junction");
        fs.writeFileSync(path.join(base, "another.bin"), "secret");
        await assert.rejects(plan("outside/another.bin"), /deployment.path/);
    });
}
run().finally(() => fs.rmSync(base, { recursive: true, force: true }));
