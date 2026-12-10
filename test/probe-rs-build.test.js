"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const tar = require("tar");
const { scenario } = require("./helpers/scenario");
const { build } = require("../scripts/build-probe-rs");
const { prepare } = require("../scripts/prepare-probe-rs");
const { prepareTargets } = require("../scripts/probe-rs-targets");
const { notices } = require("../scripts/probe-rs-notices");
const { verify, verifyVsix, assertLinuxGlibc } = require("../scripts/verify-probe-rs");

scenario("Prepare APM32 targets and preserve the GD32 and WCH package layouts", () => {
    const { Document, parseDocument } = require("yaml");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-native-targets-"));
    try {
        const source = path.join(root, "resources/probe-rs-targets");
        const shared = path.join(root, "src/hardware");
        const destination = path.join(root, "targets");
        const project = path.resolve(__dirname, "..");
        for (const directory of [source, shared, destination]) fs.mkdirSync(directory, { recursive: true });
        for (const file of ["APM32_Series.json", "APM32-flash.json", "package-variants.json", "STM32C5_Series.yaml"])
            fs.copyFileSync(path.join(project, "resources/probe-rs-targets", file), path.join(source, file));
        const flashTable = require("../src/hardware/native-flash-targets.json");
        const table = flashTable.filter(({ profile }) => profile.startsWith("apm32") || profile === "ch32f103");
        fs.writeFileSync(path.join(shared, "native-flash-targets.json"), JSON.stringify(table));
        const core = { name: "main", type: "armv7em" };
        const family = (name, chip, algorithm, flashEnd, cores = [core]) => {
            const doc = new Document({
                name,
                variants: chip
                    ? [
                          {
                              name: chip,
                              cores,
                              memory_map: [{ range: { start: 0x08000000, end: flashEnd }, cores: ["main"] }],
                              flash_algorithms: [algorithm]
                          }
                      ]
                    : [],
                flash_algorithms: algorithm
                    ? [
                          {
                              name: algorithm,
                              flash_properties: { sectors: [{ size: 2048, address: 0 }] }
                          }
                      ]
                    : []
            });
            if (chip) doc.getIn(["variants", 0, "memory_map", 0], true).tag = "!Nvm";
            fs.writeFileSync(path.join(destination, `${name}_Series.yaml`), doc.toString());
        };
        const customFamily = (name, variants, flashAlgorithms) => {
            const doc = new Document({ name, variants, flash_algorithms: flashAlgorithms });
            for (const variant of doc.get("variants", true).items) {
                for (const region of variant.get("memory_map", true).items) region.tag = "!Nvm";
            }
            fs.writeFileSync(path.join(destination, `${name}_Series.yaml`), doc.toString());
        };
        family("GD32F10x", "GD32F103RG", "gd32f10x_xd", 0x08100000);
        family("GD32F1x0");
        family("GD32F3x0", "GD32F350CB", "gd32f3x0", 0x08020000, [core, { ...core }]);
        family("GD32F30x", "GD32F303ZG", "gd32f30x_xd", 0x08100000);
        family("GD32F4xx", "GD32F403ZG", "gd32f403", 0x08100000);
        family("CH32F1", "CH32F103C8T6", "ch32-v1-usr", 0x08010000);
        customFamily(
            "STM32U3",
            [
                {
                    name: "STM32U375CE",
                    cores: [core],
                    memory_map: [
                        { name: "BANK_1", range: { start: 0x08000000, end: 0x08040000 }, cores: ["main"] },
                        { name: "BANK_2", range: { start: 0x08010000, end: 0x08050000 }, cores: ["main"] }
                    ],
                    flash_algorithms: ["stm32u3xx_1m_0800"]
                },
                {
                    name: "STM32U375CG",
                    cores: [core],
                    memory_map: [
                        { name: "BANK_1", range: { start: 0x08000000, end: 0x08080000 }, cores: ["main"] },
                        { name: "BANK_2", range: { start: 0x08010000, end: 0x08090000 }, cores: ["main"] }
                    ],
                    flash_algorithms: ["stm32u3xx_1m_0800"]
                }
            ],
            [{ name: "stm32u3xx_1m_0800" }]
        );
        customFamily(
            "STM32U5",
            ["STM32U5F7VI", "STM32U5F9VI", "STM32U5F9ZI"].map((name) => ({
                name,
                cores: [core],
                memory_map: [
                    { name: "BANK_1", range: { start: 0x08000000, end: 0x08100000 }, cores: ["main"] },
                    { name: "BANK_2", range: { start: 0x08200000, end: 0x08300000 }, cores: ["main"] }
                ],
                flash_algorithms: ["stm32u5fx_2m_0800"]
            })),
            [{ name: "stm32u5fx_2m_0800" }]
        );
        customFamily(
            "AT32F4",
            [
                {
                    name: "AT32F437ZDT7",
                    cores: [core],
                    memory_map: [{ name: "IROM1", range: { start: 0x08000000, end: 0x08070000 }, cores: ["main"] }],
                    flash_algorithms: ["at32f435_256", "at32f435_usd_512"]
                }
            ],
            [{ name: "at32f435_256" }, { name: "at32f435_448" }, { name: "at32f435_usd_512" }]
        );
        customFamily(
            "STM32WL",
            ["STM32WLE4C8", "STM32WLE4J8", "STM32WLE5C8", "STM32WLE5J8"].map((name) => ({
                name,
                cores: [core],
                memory_map: [{ name: "BANK_1", range: { start: 0x08000000, end: 0x08010000 }, cores: ["main"] }]
            })),
            [{ name: "stm32wlxx_cm4" }]
        );
        prepareTargets(root, root);
        const generated = (name) =>
            parseDocument(fs.readFileSync(path.join(destination, `${name}_Series.yaml`), "utf8")).toJS();
        assert.deepEqual(
            generated("GD32F3x0").variants.map(({ name, cores }) => [name, cores.length]),
            [
                ["GD32F350CB", 1],
                ["GD32F310CB", 1],
                ["GD32F350KB", 1]
            ]
        );
        for (const [name, algorithm] of [
            ["GD32F10x", "gd32f10x_dual"],
            ["GD32F30x", "gd32f303_dual"],
            ["GD32F4xx", "gd32f403_dual"]
        ]) {
            const target = generated(name);
            assert.deepEqual(target.variants[0].flash_algorithms, [algorithm]);
            assert.deepEqual(
                target.variants[0].memory_map.map(({ range }) => range),
                [
                    { start: 0x08000000, end: 0x08080000 },
                    { start: 0x08080000, end: 0x08100000 }
                ]
            );
            assert.deepEqual(target.flash_algorithms.at(-1).flash_properties.sectors, [
                { size: 2048, address: 0 },
                { size: 4096, address: 512 * 1024 }
            ]);
        }
        assert.deepEqual(
            generated("STM32U3").variants.map((chip) => chip.memory_map.map(({ range }) => range)),
            [
                [
                    { start: 0x08000000, end: 0x08040000 },
                    { start: 0x08040000, end: 0x08080000 }
                ],
                [
                    { start: 0x08000000, end: 0x08080000 },
                    { start: 0x08080000, end: 0x08100000 }
                ]
            ]
        );
        for (const chip of generated("STM32U5").variants) {
            assert.deepEqual(
                chip.memory_map.map(({ range }) => range),
                [
                    { start: 0x08000000, end: 0x08100000 },
                    { start: 0x08100000, end: 0x08200000 }
                ]
            );
        }
        assert.deepEqual(generated("AT32F4").variants[0].flash_algorithms, ["at32f435_448", "at32f435_usd_512"]);
        for (const chip of generated("STM32WL").variants) {
            assert.deepEqual(chip.flash_algorithms, ["stm32wlxx_cm4"]);
        }
        assert.deepEqual(generated("CH32F1").variants[0].package_variants, ["CH32F103C8U6"]);
        const apm = generated("APM32").variants;
        assert.deepEqual(apm.find((chip) => chip.name === "APM32F407VG").flash_algorithms, ["apm32_f4_sector"]);
        assert.deepEqual(apm.find((chip) => chip.name === "APM32F003F6").flash_algorithms, []);
        assert.equal(apm.find((chip) => chip.name === "APM32F003F6").memory_map[0].range.start, 0);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

scenario("Compare patched dependency contents against the validated archive and patches on every build", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-native-source-"));
    try {
        const cargoHome = path.join(root, "cargo");
        const cache = path.join(cargoHome, "registry", "cache", "fixture");
        const source = path.join(root, "probe-rs-0.32.0");
        const native = path.join(root, "native", "probe-rs");
        for (const directory of [cache, source, native]) fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(source, "source.rs"), "original\n");
        const archive = path.join(cache, "probe-rs-0.32.0.crate");
        tar.c({ file: archive, cwd: root, gzip: true, sync: true }, [path.basename(source)]);
        const archiveSha256 = crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
        const first = path.join(native, "0001-cmsis-dap-read-interface-string.patch");
        const second = path.join(native, "0002-configure-ahb-ap-cacheability.patch");
        fs.writeFileSync(first, "--- a/source.rs\n+++ b/source.rs\n@@ -1 +1 @@\n-original\n+patched\n");
        fs.writeFileSync(second, "--- a/source.rs\n+++ b/source.rs\n@@ -1 +1 @@\n-patched\n+final\n");
        const patchSource = (staging, file) => {
            assert.ok([first, second].includes(file));
            const stagedFile = path.join(staging, "source.rs");
            const contents = fs.readFileSync(file, "utf8");
            const original = /^-(?!-)(.+)$/m.exec(contents)[1];
            const replacement = /^\+(?!\+)(.+)$/m.exec(contents)[1];
            assert.equal(fs.readFileSync(stagedFile, "utf8"), original + "\n");
            fs.writeFileSync(stagedFile, replacement + "\n");
        };
        const options = { root, cargoHome, archiveSha256, patchSource, addTargets: () => {} };
        prepare(options);
        const cached = path.join(native, "target", "patched-probe-rs");
        const cachedSource = path.join(cached, "source.rs");
        const cachedMtime = fs.statSync(cachedSource).mtimeMs;
        prepare(options);
        assert.equal(fs.statSync(cachedSource).mtimeMs, cachedMtime);
        fs.writeFileSync(cachedSource, "modified\n");
        prepare(options);
        assert.equal(fs.readFileSync(cachedSource, "utf8"), "final\n");
        fs.writeFileSync(path.join(cached, "extra.rs"), "untracked\n");
        prepare(options);
        assert.deepEqual(fs.readdirSync(cached), ["source.rs"]);
        fs.writeFileSync(second, fs.readFileSync(second, "utf8").replace("+final", "+updated"));
        prepare(options);
        assert.equal(fs.readFileSync(cachedSource, "utf8"), "updated\n");
        fs.appendFileSync(archive, "changed");
        assert.throws(() => prepare(options), /Invalid probe-rs .* source archive/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

scenario("Reject Linux helpers that require symbols newer than glibc 2.28", () => {
    const requirements = (...names) =>
        [
            "Version definition section '.gnu.version_d' contains 1 entry:",
            "  0x0010: Rev: 1  Flags: none  Index: 2  Cnt: 1  Name: GLIBC_99.9",
            "Version needs section '.gnu.version_r' contains 1 entry:",
            ...names.map((name) => `  0x0010: Name: ${name}  Flags: none  Version: 2`)
        ].join("\n");
    assertLinuxGlibc(requirements("GLIBC_2.2.5", "GLIBC_2.9", "GLIBC_2.28", "GCC_3.0", "GLIBCXX_3.4.29"));
    for (const version of ["GLIBC_2.28.1", "GLIBC_2.34", "GLIBC_PRIVATE", "GLIBC_ABI_DT_RELR"])
        assert.throws(() => assertLinuxGlibc(requirements("GLIBC_2.28", version)), /glibc 2\.28/);
    assert.throws(() => assertLinuxGlibc(requirements("GCC_3.0")), /no readable glibc version/);
});

scenario("native packaging retains binary identity and dependency license text", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-native-build-"));
    try {
        const native = path.join(root, "native", "probe-rs", "target", "release");
        fs.mkdirSync(native, { recursive: true });
        const targetSources = path.join(root, "resources", "probe-rs-targets");
        fs.mkdirSync(targetSources, { recursive: true });
        fs.writeFileSync(path.join(targetSources, "STM32C5-LICENSE.md"), "Copyright STMicroelectronics");
        const file = "emberprobe-probe-rs" + (process.platform === "win32" ? ".exe" : "");
        fs.writeFileSync(path.join(native, file), "native fixture");
        const pkg = path.join(root, "dependency");
        fs.mkdirSync(pkg);
        fs.writeFileSync(path.join(pkg, "LICENSE-MIT"), "Copyright fixture license");
        fs.mkdirSync(path.join(pkg, "NOTICE-directory"));
        const metadata = {
            packages: [
                { name: "emberprobe-probe-rs" },
                {
                    name: "fixture",
                    version: "1",
                    license: "MIT",
                    manifest_path: path.join(pkg, "Cargo.toml")
                }
            ]
        };
        const calls = [];
        const preparations = [];
        const prepareSource = (options) => preparations.push(options);
        const output = build({
            root,
            cargo: "fake-cargo",
            prepareSource,
            run: (exe, args) => {
                calls.push([exe, args]);
                return { status: 0, stdout: JSON.stringify(metadata) };
            }
        });
        assert.deepEqual(preparations, [{ root, cargo: "fake-cargo" }]);
        assert.equal(calls.length, 2);
        assert.ok(calls.every(([, args]) => args.includes("--locked")));
        assert.match(fs.readFileSync(path.join(output, "THIRD_PARTY_NOTICES.txt"), "utf8"), /Copyright fixture/);
        assert.match(
            fs.readFileSync(path.join(output, "THIRD_PARTY_NOTICES.txt"), "utf8"),
            /STM32C5 DFP 2\.1\.0[\s\S]*Copyright STMicroelectronics/
        );
        assert.deepEqual(verify(path.dirname(output)), [`${process.platform}-${process.arch}`]);
        assert.throws(() => verify(path.dirname(output), true), /matrix/);
        for (const variant of ["complete", "missing", "tampered"]) {
            const zip = new (require("yazl").ZipFile)();
            const names = [file, "manifest.json", "THIRD_PARTY_NOTICES.txt"];
            if (variant === "missing") names.pop();
            for (const name of names) {
                const bytes =
                    variant === "tampered" && name === file
                        ? Buffer.from("wrong")
                        : fs.readFileSync(path.join(output, name));
                zip.addBuffer(bytes, `extension/resources/probe-rs/${process.platform}-${process.arch}/${name}`, {
                    mode: 0o100755
                });
            }
            const archive = path.join(root, `${variant}.vsix`);
            await new Promise((resolve, reject) => {
                const stream = fs.createWriteStream(archive);
                stream.on("finish", resolve);
                stream.on("error", reject);
                zip.outputStream.on("error", reject);
                zip.outputStream.pipe(stream);
                zip.end();
            });
            if (variant === "complete") await verifyVsix(archive, path.dirname(output));
            else await assert.rejects(verifyVsix(archive, path.dirname(output)), /VSIX native/);
        }
        fs.writeFileSync(path.join(output, file), "tampered");
        assert.throws(() => verify(path.dirname(output)), /identity/);
        assert.throws(() => build({ root, prepareSource, run: () => ({ status: 1 }) }), /failed/);
        assert.throws(
            () => build({ root, prepareSource, run: () => ({ error: new Error("spawn unavailable") }) }),
            /unavailable/
        );
        assert.throws(() => notices({ packages: [{ ...metadata.packages[1], license_file: "../escape" }] }), /escapes/);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
})
    .then(() => console.log("probe-rs build and packaging tests passed"))
    .catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
