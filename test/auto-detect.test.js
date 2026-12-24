"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const fs = require("fs");
const os = require("os");
const path = require("path");
const targets = require("../src/hardware/targetDetection");
const { probeCandidates } = require("../src/hardware/probeDetection");
const { extractProjectParts, DeviceIdentityService } = require("../src/services/deviceIdentityService");
const autoDetect = require("../src/autoDetect");
const flashCommon = require("../src/hardware/flashCommon");
const { ConfigurationStore } = require("../src/services/configurationStore");
const { CubeMxConfiguration } = require("../src/services/cubemxConfiguration");
const { AgentOperations } = require("../src/services/agentOperations");
const { createAgentRoutes } = require("../src/services/agentRoutes");
const { loadProvider } = require("./helpers/load-provider");

function elfHeader(machine) {
    const header = Buffer.alloc(52);
    header.writeUInt32BE(0x7f454c46, 0);
    header[4] = 1;
    header[5] = 1;
    header[6] = 1;
    header.writeUInt16LE(machine, 18);
    return header;
}

// ELF32 header + section name table + section headers (null, .shstrtab, then `sections`).
function elfWithSections(machine, sections) {
    const names = ["", ".shstrtab", ...sections.map((section) => section.name)];
    const offsets = [];
    let strtab = "";
    for (const name of names) {
        offsets.push(strtab.length);
        strtab += `${name}\0`;
    }
    const strtabBytes = Buffer.from(strtab, "latin1");
    const shoff = 52 + strtabBytes.length;
    const table = Buffer.alloc(names.length * 40);
    const entry = (index, type, offset, size) => {
        table.writeUInt32LE(offsets[index], index * 40);
        table.writeUInt32LE(type, index * 40 + 4);
        table.writeUInt32LE(offset, index * 40 + 16);
        table.writeUInt32LE(size, index * 40 + 20);
    };
    entry(1, 3, 52, strtabBytes.length);
    sections.forEach((section, i) => entry(i + 2, section.type ?? 1, 0, section.size ?? 16));
    const header = elfHeader(machine);
    header.writeUInt32LE(shoff, 32);
    header.writeUInt16LE(40, 46);
    header.writeUInt16LE(names.length, 48);
    header.writeUInt16LE(1, 50);
    return Buffer.concat([header, strtabBytes, table]);
}

function write(root, relative, content, mtime) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    if (mtime) fs.utimesSync(file, mtime, mtime);
    return file;
}

function walk(root) {
    const out = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const full = path.join(root, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else out.push(full);
    }
    return out;
}

// Minimal findFiles: the production globs are exercised through the shared predicates.
function fakeVscode(root) {
    return {
        workspace: {
            findFiles: async (glob) => {
                const files = walk(root);
                const ignoredProject = (file) => targets.isIgnoredProjectPath(file, root);
                const ignoredElf = (file) =>
                    path
                        .relative(root, file)
                        .split(path.sep)
                        .some((part) => targets.ELF_IGNORED_DIRS.includes(part));
                const selected =
                    glob === targets.ELF_FILE_GLOB
                        ? files.filter((file) => targets.isElfCandidateName(file) && !ignoredElf(file))
                        : files.filter((file) => targets.sourcePriority(file) >= 0 && !ignoredProject(file));
                return selected.map((fsPath) => ({ fsPath }));
            }
        }
    };
}

const noProbe = async () => ({ probe: "", candidates: [], notes: [] });

(async () => {
    // Every rule's own family name resolves to exactly that rule; no prefix overlaps.
    const samples = {
        stm32f103c8t6: "stm32f1x.cfg",
        stm32f103zgt6tr: "stm32xl.cfg",
        "-DSTM32F103xG": "stm32xl.cfg",
        STM32F10X_XL: "stm32xl.cfg",
        stm32f030f4: "stm32f0x.cfg",
        stm32f407vgtx: "stm32f4x.cfg",
        "-DSTM32F407xx": "stm32f4x.cfg",
        "/DSTM32F407xx": "stm32f4x.cfg",
        "startup_stm32f407xx.s": "stm32f4x.cfg",
        stm32c031c6: "stm32c0x.cfg",
        stm32c562re: "stm32c5x.cfg",
        "-DSTM32C5A3xx": "stm32c5x.cfg",
        stm32g071rb: "stm32g0x.cfg",
        stm32h563zitx: "stm32h5x.cfg",
        stm32h7r3l8: "stm32h7rsx.cfg",
        stm32h7s7l8: "stm32h7rsx.cfg",
        stm32h743zitx: "stm32h7x_dual_bank.cfg",
        stm32h745zitx: "stm32h7x_dual_bank.cfg",
        stm32h723zgtx: "stm32h7x.cfg",
        stm32h750vbtx: "stm32h7x.cfg",
        stm32n657x0: "stm32n6x.cfg",
        stm32u083rc: "stm32u0x.cfg",
        stm32u385rg: "stm32u3x.cfg",
        stm32u575zi: "stm32u5x.cfg",
        stm32wb55rg: "stm32wbx.cfg",
        stm32wba25ce: "stm32wba2x.cfg",
        stm32wba52cg: "stm32wba5x.cfg",
        stm32wba65ri: "stm32wba6x.cfg",
        stm32wb05kz: "",
        stm32wle5jc: "stm32wlx.cfg",
        gd32e230c8t6: "gigadevice/gd32e23x.cfg",
        gd32vf103cbt6: "gigadevice/gd32vf103.cfg",
        apm32f103cb: "geehy/apm32f1x.cfg",
        nrf52840: "nordic/nrf52.cfg",
        nrf5340: "nordic/nrf53.cfg",
        MB9BF568R: "fm4_mb9bf568r.cfg",
        S6E2CCAJ0A: "fm4_s6e2ccaj0a.cfg",
        MB9BF566R: "",
        S6E2CC: "",
        nrf54l15: "nordic/nrf54l.cfg",
        nrf9160: "nordic/nrf91.cfg",
        rp2040: "rp2040.cfg",
        rp2350: "rp2350.cfg",
        esp32: "esp32.cfg",
        "ESP32-WROOM": "esp32.cfg",
        esp32s3: "esp32s3.cfg",
        "ESP32-S3": "esp32s3.cfg",
        esp32c3: "esp32c3.cfg",
        esp32c5: "esp32c5.cfg",
        "ESP32-C5": "esp32c5.cfg",
        "ESP32-C6": "esp32c6.cfg",
        esp32c61: "esp32c61.cfg",
        "ESP32-C61": "esp32c61.cfg",
        esp32h2: "esp32h2.cfg",
        "Host Link": "",
        xrp2040: "",
        GD32F303RC: "gigadevice/gd32f30x.cfg",
        MSPM0G3507: "ti/mspm0.cfg",
        MSPM0L1306: "ti/mspm0.cfg",
        EFR32MG24: "silabs/xg24.cfg",
        EFM32PG23: "silabs/xg23.cfg",
        EFR32BG29: "silabs/xg29.cfg",
        EFR32BG22: "",
        HT32F49163: "holtek/ht32f4x.cfg",
        M031SD2AE: "numicro.cfg",
        "NuMicro M031": "numicro.cfg",
        MAX32650: "max32650.cfg",
        MAX32655: "max32655.cfg",
        MAX32666: "max32666.cfg",
        // ST wireless
        STM32W108CB: "stm32w108xx.cfg",
        "BlueNRG-1": "bluenrg-x.cfg",
        BLUENRG_2: "bluenrg-x.cfg",
        "BlueNRG-LP": "bluenrg-x.cfg",
        "BlueNRG-LPS": "bluenrg-x.cfg",
        "BlueNRG-LPF": "bluenrg-x.cfg",
        // TI
        AM13E2301: "ti/am13e230x.cfg",
        CC1310F128: "ti/cc13x0.cfg",
        CC1352R1: "ti/cc13x2.cfg",
        CC1352P7: "",
        CC2640R2F: "ti/cc26x0.cfg",
        CC2652RB: "ti/cc26x2.cfg",
        CC2652R7: "ti/cc26x2x7.cfg",
        CC2652P7: "ti/cc26x2x7.cfg",
        CC3220SF: "ti/cc3220sf.cfg",
        CC3220S: "",
        CC3200: "",
        MSP432P401R: "ti/msp432.cfg",
        MSP432P4011: "ti/msp432.cfg",
        LM3S6965: "ti/stellaris.cfg",
        // NXP Kinetis / LPC / NHS / QN / S32K
        MKE02Z64: "ke0x.cfg",
        KEA128: "ke0x.cfg",
        MKE18F512: "ke1xf.cfg",
        MKE16Z64: "ke1xz.cfg",
        MK40DX256: "k40.cfg",
        MK60DN512: "k60.cfg",
        MK64FN1M0: "kx.cfg",
        MK22FN512: "kx.cfg",
        MKL25Z128: "kl25.cfg",
        MKL46Z256: "kl46.cfg",
        MKL03Z32: "klx.cfg",
        S32K144: "s32k.cfg",
        S32K116: "s32k.cfg",
        S32K344: "",
        LPC11U14: "lpc11xx.cfg",
        LPC1227: "lpc12xx.cfg",
        LPC1343: "lpc13xx.cfg",
        LPC1768: "lpc17xx.cfg",
        LPC1850: "lpc1850.cfg",
        LPC4088: "lpc40xx.cfg",
        LPC4350: "lpc4350.cfg",
        LPC4357: "lpc4357.cfg",
        LPC4370: "lpc4370.cfg",
        LPC804: "lpc8xx.cfg",
        LPC824: "lpc8xx.cfg",
        LPC845: "lpc84x.cfg",
        LPC8N04: "lpc8nxx.cfg",
        NHS3100: "nhs31xx.cfg",
        QN9080: "qn908x.cfg",
        // Microchip SAM
        ATSAMD21G18A: "at91samdXX.cfg",
        SAMD21G18A: "at91samdXX.cfg",
        SAMR21G18A: "at91samdXX.cfg",
        SAML21J18B: "at91samdXX.cfg",
        SAML10E16A: "",
        SAMC21J18A: "at91samdXX.cfg",
        SAMD51J20A: "atsame5x.cfg",
        SAME54P20A: "atsame5x.cfg",
        ATSAMG55J19: "at91samg5x.cfg",
        ATSAMV71Q21: "atsamv.cfg",
        ATSAME70Q21: "atsamv.cfg",
        ATSAMS70Q21: "atsamv.cfg",
        ATSAM3X8E: "at91sam3ax_8x.cfg",
        SAM3A4C: "at91sam3ax_4x.cfg",
        SAM3N4C: "at91sam3nXX.cfg",
        SAM3S4C: "at91sam3sXX.cfg",
        ATSAM3U4E: "at91sam3u4e.cfg",
        SAM3U1C: "at91sam3u1c.cfg",
        SAM4C32E: "at91sam4c32x.cfg",
        SAM4C16C: "at91sam4cXXX.cfg",
        SAM4LC4C: "at91sam4lXX.cfg",
        SAM4SD32C: "at91sam4sd32x.cfg",
        SAM4S16C: "at91sam4sXX.cfg",
        // Silicon Labs
        EM357: "em357.cfg",
        EM358: "em358.cfg",
        SIM3U167: "sim3x.cfg",
        EFM32GG990F1024: "silabs/series0.cfg",
        EFM32TG840F32: "silabs/series0.cfg",
        EFM32G890F128: "silabs/series0.cfg",
        EFM32GG11B820: "silabs/series1.cfg",
        EFM32PG12B500: "silabs/series1.cfg",
        EFR32MG12P432: "silabs/series1.cfg",
        EFR32BG13P632: "silabs/series1.cfg",
        // ADI / Bouffalo / Infineon / Milandr / NIIET / Nuvoton / Qorvo / onsemi / SiFive / Synwit
        ADUCM360: "aducm360.cfg",
        MAX32620: "max32620.cfg",
        MAX32625: "max32625.cfg",
        MAX32630: "max3263x.cfg",
        MAX32670: "max32670.cfg",
        MAX32672: "max32672.cfg",
        MAX32675: "max32675.cfg",
        MAX32680: "max32680.cfg",
        MAX32690: "max32690.cfg",
        BL602: "bl602.cfg",
        BL616: "",
        BL702: "bl702.cfg",
        BL702L: "bl702l.cfg",
        "PSoC 4": "psoc4.cfg",
        CY8C4245AXI: "psoc4.cfg",
        PSoC5LP: "psoc5lp.cfg",
        CY8C5888LTI: "psoc5lp.cfg",
        PSoC6: "psoc6.cfg",
        CY8C6247BZI: "psoc6.cfg",
        XMC1302: "xmc1xxx.cfg",
        XMC4500: "xmc4xxx.cfg",
        "1986ВЕ1Т": "1986ве1т.cfg",
        "1986VE1T": "1986ве1т.cfg",
        MDR32F9Q2I: "mdr32f9q2i.cfg",
        K1921VK01T: "k1921vk01t.cfg",
        NPCX796F: "npcx.cfg",
        M451RG6AE: "numicroM4.cfg",
        NUC472HI8AE: "numicroM4.cfg",
        M487KIDAE: "",
        PAC5523: "qorvo/pac55xx.cfg",
        RSL10: "rsl10.cfg",
        HiFive1: "sifive/hifive1.cfg",
        "HiFive1 Rev B": "sifive/hifive1-rev-b.cfg",
        FE310: "",
        SWM050: "swm050.cfg"
    };
    for (const [text, expected] of Object.entries(samples))
        assert.strictEqual(targets.targetFromText(text), expected, text);

    // Explicit device fields from vendor project files.
    const fields = {
        "Mcu.Name=STM32F407V(E-G)Tx\nMcu.UserName=STM32F407VGTx": "STM32F407VGTx",
        "<Device>STM32F103C8</Device>": "STM32F103C8",
        "<name>OGChipSelectEditMenu</name>\n<state>STM32F407VG\tST STM32F407VG</state>": "STM32F407VG",
        '<option id="x" superClass="com.st.stm32cube.ide.mcu.gnu.managedbuild.option.target_mcu" value="STM32G474RETx" valueType="string"/>':
            "STM32G474RETx",
        "[env:x]\nboard_build.mcu = stm32f401cc": "stm32f401cc",
        'CONFIG_IDF_TARGET="esp32c3"': "esp32c3"
    };
    for (const [text, expected] of Object.entries(fields)) assert.strictEqual(targets.deviceField(text), expected);

    // An explicit but unknown device never falls back to incidental text.
    assert.strictEqual(targets.targetFromText("<Device>GD32F403RG</Device>\n<!-- ported from stm32f103 -->"), "");
    // A file naming two families is ambiguous; filenames win over content.
    assert.strictEqual(targets.targetFromText("/* migrated from stm32f103 */ for STM32F407"), "");
    assert.strictEqual(
        targets.resolveTarget([{ file: "/p/STM32F407VGTX_FLASH.ld", text: "/* migrated from stm32f103 */" }]).target,
        "stm32f4x.cfg"
    );
    // Generic and specific variants of one family are not ambiguous.
    assert.strictEqual(targets.targetFromText("STM32H743xx Drivers/STM32H7xx_HAL_Driver"), "stm32h7x_dual_bank.cfg");
    assert.strictEqual(targets.targetFromText("CC2652R7 cc2652"), "ti/cc26x2x7.cfg");
    assert.strictEqual(targets.targetFromText("SAM4SD32C SAM4S"), "at91sam4sd32x.cfg");
    assert.strictEqual(targets.targetFromText("BL702L BL702"), "bl702l.cfg");
    assert.strictEqual(targets.targetFromText("HiFive1 Rev B (HiFive1)"), "sifive/hifive1-rev-b.cfg");
    assert.strictEqual(targets.targetArch("gd32vf103.cfg"), "riscv");
    assert.strictEqual(targets.targetArch("gd32e23x.cfg"), "arm");
    assert.strictEqual(targets.targetArch("ti_cc26x2x7.cfg"), "arm");
    assert.strictEqual(targets.targetArch("bl616.cfg"), "riscv");
    assert.strictEqual(targets.targetArch("bl602.cfg"), "riscv");
    assert.strictEqual(targets.targetArch("sifive/hifive1-rev-b.cfg"), "riscv");
    assert.strictEqual(targets.targetArch("ti/cc26x2x7.cfg"), "arm");
    assert.strictEqual(targets.targetArch("max32690.cfg"), "arm");

    // Higher-trust sources decide; conflicting .ioc files are ambiguous, a preferred one decides alone.
    const ordered = targets.orderProjectFiles([
        "/w/lib/CMakeLists.txt",
        "/w/app/app.ioc",
        "/w/boot/boot.ioc",
        "/w/app/STM32F407VGTX_FLASH.ld"
    ]);
    assert.deepStrictEqual(ordered, [
        "/w/app/app.ioc",
        "/w/boot/boot.ioc",
        "/w/app/STM32F407VGTX_FLASH.ld",
        "/w/lib/CMakeLists.txt"
    ]);
    const entries = [
        { file: "/w/app/app.ioc", text: "Mcu.UserName=STM32F407VGTx" },
        { file: "/w/boot/boot.ioc", text: "Mcu.UserName=STM32F030F4Px" },
        { file: "/w/lib/CMakeLists.txt", text: "GCC_RP2040" }
    ];
    scenario("A linker chip can refine to its own EVK but never to another project or chip", () => {
        const resolveBoard = (file, text) =>
            targets.resolveTarget([
                { file: "/p/linker/hpm6280.ld", text: "" },
                { file, text }
            ]).boardTarget;
        assert.strictEqual(resolveBoard("/p/CMakeLists.txt", "set(BOARD hpm6200evk)"), "hpmicro/hpm6200evk.cfg");
        assert(!resolveBoard("/p/CMakeLists.txt", "set(BOARD hpm6750evk)"));
        assert(!resolveBoard("/p/CMakeLists.txt", "if(FALSE)\nset(BOARD hpm6200evk)\nendif()"));
        assert(!resolveBoard("/other/CMakeLists.txt", "set(BOARD hpm6200evk)"));
    });
    const conflict = targets.resolveTarget(entries);
    assert.strictEqual(conflict.target, "");
    assert.deepStrictEqual(conflict.candidates.sort(), ["stm32f0x.cfg", "stm32f4x.cfg"]);
    const preferred = targets.resolveTarget(entries, { preferred: "/w/app/app.ioc" });
    assert.strictEqual(preferred.target, "stm32f4x.cfg");
    assert.strictEqual(preferred.projectDir, path.dirname("/w/app/app.ioc"));
    assert.strictEqual(targets.resolveTarget(entries.slice(2)).target, "rp2040.cfg");

    // ELF selection: architecture mismatches are rejected, project images win, ties are deterministic.
    assert.deepStrictEqual(targets.elfHeaderInfo(elfHeader(40)), { machine: 40, arch: "arm" });
    assert.strictEqual(targets.elfHeaderInfo(Buffer.from("not an elf at all....")), null);
    const images = [
        { file: path.resolve("/w/vendor/prebuilt.elf"), mtimeMs: 300, arch: "arm" },
        { file: path.resolve("/w/app/build/app.elf"), mtimeMs: 100, arch: "arm" },
        { file: path.resolve("/w/riscv/fw.elf"), mtimeMs: 500, arch: "riscv" }
    ];
    assert.strictEqual(
        targets.chooseElf(images, { target: "stm32f4x.cfg", projectDir: path.resolve("/w/app") }).elf,
        path.resolve("/w/app/build/app.elf")
    );
    const unpaired = targets.chooseElf(images, { target: "stm32f4x.cfg" });
    assert.strictEqual(unpaired.elf, path.resolve("/w/vendor/prebuilt.elf"));
    assert.deepStrictEqual(unpaired.rejected, [path.resolve("/w/riscv/fw.elf")]);
    assert.strictEqual(targets.chooseElf(images.slice(2), { target: "stm32f4x.cfg" }).elf, "");
    assert.strictEqual(targets.chooseElf(images).elf, path.resolve("/w/riscv/fw.elf"));

    // Debug info outranks mtime: a newer stripped Release image loses to an older Debug image.
    const debugElf = path.resolve("/w/app/build/Debug/app.elf");
    const releaseElf = path.resolve("/w/app/build/Release/app.elf");
    const builds = [
        { file: releaseElf, mtimeMs: 1001, arch: "arm", dwarf: false },
        { file: debugElf, mtimeMs: 1000, arch: "arm", dwarf: true }
    ];
    const projectDir = path.resolve("/w/app");
    assert.strictEqual(targets.chooseElf(builds, { target: "stm32f4x.cfg", projectDir }).elf, debugElf);
    const bothDebug = builds.map((image) => ({ ...image, dwarf: true }));
    assert.strictEqual(targets.chooseElf(bothDebug, { target: "stm32f4x.cfg", projectDir }).elf, releaseElf);
    const unknown = [builds[0], { ...builds[1], dwarf: undefined }];
    assert.strictEqual(targets.chooseElf(unknown, { projectDir }).elf, debugElf, "unknown DWARF ranks like DWARF");
    const unknownNewer = [{ ...builds[0], dwarf: undefined }, builds[1]];
    assert.strictEqual(targets.chooseElf(unknownNewer, { projectDir }).elf, releaseElf, "unknown ties go by mtime");
    const unchecked = builds.map(({ dwarf: _dwarf, ...image }) => image);
    assert.strictEqual(targets.chooseElf(unchecked, { projectDir }).elf, releaseElf, "no DWARF data keeps mtime order");
    // The project root still decides first, and architecture rejection ignores debug info.
    const outside = [{ file: path.resolve("/w/vendor/debug.elf"), mtimeMs: 2000, arch: "arm", dwarf: true }, builds[0]];
    assert.strictEqual(targets.chooseElf(outside, { projectDir }).elf, releaseElf);
    const foreign = [...builds, { file: path.resolve("/w/riscv/fw.elf"), mtimeMs: 5000, arch: "riscv", dwarf: true }];
    const foreignChoice = targets.chooseElf(foreign, { target: "stm32f4x.cfg", projectDir });
    assert.strictEqual(foreignChoice.elf, debugElf);
    assert.deepStrictEqual(foreignChoice.rejected, [path.resolve("/w/riscv/fw.elf")]);

    // Probe names must start at a word boundary.
    assert.deepStrictEqual(probeCandidates("Microsoft Host Link Adapter\nMenu Link"), []);
    assert.deepStrictEqual(probeCandidates("STLINK-V3\nNuvoton Nu-Link"), ["stlink.cfg", "nulink.cfg"]);
    assert.deepStrictEqual(probeCandidates("WCH CH347T\nT-Head CK-Link"), ["ch347.cfg", "cklink.cfg"]);

    // SVD identity: one CubeMX project yields one exact part.
    const ioc = [
        "Mcu.CPN=STM32F407VGT6",
        "Mcu.Family=STM32F4",
        "Mcu.Name=STM32F407V(E-G)Tx",
        "Mcu.UserName=STM32F407VGTx",
        "ProjectManager.DeviceId=STM32F407VGTx"
    ].join("\n");
    assert.deepStrictEqual(extractProjectParts(ioc), ["STM32F407VGTX"]);
    const identity = new DeviceIdentityService().resolve({
        project: extractProjectParts(ioc).map((part) => ({ part, file: "a.ioc" })),
        target: "stm32f4x.cfg"
    });
    assert.strictEqual(identity.exact, true);
    assert.strictEqual(identity.device, "STM32F407VGTX");

    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auto-detect-")));
    try {
        await scenario("Resolve only supported Artery parts and use capacity-specific GD32 targets", () => {
            const cases = {
                AT32F421C8T7: "artery/at32f4x.cfg",
                AT32F403ACGU7: "artery/at32f4x-1024.cfg",
                AT32F407RGT7: "artery/at32f4x-1024.cfg",
                AT32F407AVGT7: "artery/at32f4x-1024.cfg",
                AT32F435VCT7: "artery/at32f4x.cfg",
                "AT32WB415CCU7-7": "artery/at32f4x.cfg",
                AT32F435VGT7: "artery/at32f43x-1024.cfg",
                AT32F435CGU7: "artery/at32f43x-1024.cfg",
                AT32F437ZGT7: "artery/at32f43x-1024.cfg",
                AT32F435VGH7: "",
                AT32F437ZMT7: "",
                AT32F4212: "",
                GD32F130C8T6: "gigadevice/gd32f1x0.cfg",
                GD32F150G6U6: "gigadevice/gd32f1x0-32.cfg",
                GD32F130F4P6: "gigadevice/gd32f1x0-16.cfg",
                GD32F350C8T6: "gigadevice/gd32f3x0.cfg",
                GD32F350CBT6: "gigadevice/gd32f3x0-128.cfg",
                GD32F310CBT6: "",
                GD32F303CCT6: "gigadevice/gd32f30x.cfg",
                GD32F303ZET6: "gigadevice/gd32f30x-512.cfg",
                GD32F303CG: "gigadevice/gd32f30x-1024.cfg",
                GD32F303ZGT6: "gigadevice/gd32f30x-1024.cfg",
                GD32F303VIT6: "gigadevice/gd32f30x-2048.cfg",
                GD32F303RKT6: "gigadevice/gd32f30x-3072.cfg",
                GD32F303CIT6: "",
                GD32F403VGT6: "",
                GD32F103C8T6: "gigadevice/gd32f10x.cfg",
                GD32F103CBT6: "gigadevice/gd32f10x-128.cfg",
                APM32E103CCT6: "geehy/apm32e103.cfg",
                APM32E103VET6: "geehy/apm32e103-512.cfg",
                APM32E103VET6S: "geehy/apm32e103-512.cfg",
                APM32E030F8P6: "geehy/apm32e030.cfg",
                APM32F003F6U7: "",
                CH32F103C8T6: "wch/ch32f103.cfg",
                CH32F103C6T6: "wch/ch32f103-32.cfg",
                CH32V103C8T6: ""
            };
            for (const [device, config] of Object.entries(cases)) {
                assert.strictEqual(targets.targetFromText(device), config, device);
                assert.strictEqual(
                    targets.resolveTarget([{ file: "demo.uvprojx", text: `<Device>${device}</Device> STM32F103` }])
                        .target,
                    config,
                    device
                );
                if (config) assert.strictEqual(targets.targetArch(config), "arm");
            }
            assert.strictEqual(targets.targetFromText("GD32F350C8T6 GD32F350CBT6"), "");
            assert.deepStrictEqual(extractProjectParts("target AT32F421C8T7"), ["AT32F421C8T7"]);
        });

        await scenario("Infer CubeMX2 devices and pair their ELF in extension and shared skill detection", async () => {
            const cubeRoot = path.join(root, "cube2");
            const content = fs.readFileSync(path.join(__dirname, "fixtures/cubemx2/c593.ioc2"), "utf8");
            const project = write(cubeRoot, "app/board.IOC2", content);
            const image = write(cubeRoot, "app/build/debug.elf", elfHeader(40), 100);
            write(cubeRoot, "other/newer.elf", elfHeader(40), 200);
            write(cubeRoot, "app/STM32F407VGTX_FLASH.ld", "");
            const v = fakeVscode(cubeRoot);
            assert(targets.PROJECT_FILE_GLOB.includes("*.ioc2"));
            assert(targets.PROJECT_FILE_GLOB.includes("*.IOC2"));
            assert.strictEqual(targets.sourcePriority(project), 0);
            assert.strictEqual(targets.deviceField(content), "STM32C593RET6");
            assert.deepStrictEqual(extractProjectParts(content), ["STM32C593RET6"]);
            assert.deepStrictEqual(await autoDetect.cubeMxChipModels(project), ["STM32C593RET6"]);
            const detected = await autoDetect.detectWorkspace(v, { detectProbe: noProbe });
            assert.strictEqual(detected.mcu, "stm32c5x.cfg");
            assert.strictEqual(detected.elf, image);
            assert.strictEqual(detected.mcuSource, project);
            const preflight = flashCommon.inferTargetDetails(cubeRoot);
            assert.strictEqual(preflight.target, detected.mcu);
            assert.strictEqual(preflight.projectDir, path.dirname(project));
            const identity = new DeviceIdentityService();
            assert.strictEqual(identity.resolve({ workspacePath: cubeRoot }).device, "STM32C593RET6");
            assert.strictEqual((await identity.resolveAsync({ workspacePath: cubeRoot })).device, "STM32C593RET6");
            const conflict = write(cubeRoot, "boot/boot.ioc", "Mcu.UserName=STM32F407VGTx");
            assert.strictEqual((await autoDetect.detectWorkspace(v, { detectProbe: noProbe })).mcu, "");
            const state = new Map();
            v.workspace.workspaceFolders = [{ uri: { fsPath: cubeRoot } }];
            const host = {
                _context: { workspaceState: state },
                _availableOpenOcdScripts: async (reveal) => {
                    assert.strictEqual(reveal, false);
                    return { targets: ["stm32c5x.cfg", "stm32f4x.cfg"], interfaces: ["stlink.cfg"] };
                },
                _probeConnectionService: {
                    detectProbe: async () => ({ probe: "", candidates: ["stlink.cfg", "xds110.cfg"], notes: [] })
                }
            };
            host._cubemxConfiguration = new CubeMxConfiguration({ context: host._context, vscode: v });
            host._agentOps = new AgentOperations(host, { vscode: v, ManagedOpenOcdSession: null });
            const discover = createAgentRoutes(host)["project.discover"];
            const ambiguous = await discover();
            assert.deepStrictEqual(ambiguous.iocCandidates, [conflict, project].sort());
            assert.strictEqual(ambiguous.iocPath, "");
            assert.strictEqual(ambiguous.mcu, "");
            assert.strictEqual(state.size, 0, "a preview never persists discovery results");
            state.set("mcu.iocPath", project);
            const selectedProject = await discover();
            assert.strictEqual(selectedProject.iocPath, project);
            assert.strictEqual(selectedProject.elf, image);
            assert.strictEqual(selectedProject.mcu, "stm32c5x.cfg");
            assert.strictEqual(selectedProject.debugger, "stlink.cfg");
            assert.deepStrictEqual([...state], [["mcu.iocPath", project]]);
            assert.strictEqual(
                (await autoDetect.detectWorkspace(v, { ioc: project, detectProbe: noProbe })).mcu,
                "stm32c5x.cfg"
            );
            fs.unlinkSync(conflict);
            const unavailable = await autoDetect.detectWorkspace(v, {
                detectProbe: noProbe,
                targets: ["stm32f4x.cfg"]
            });
            assert.strictEqual(unavailable.mcu, "");
            assert.strictEqual(unavailable.mcuUnavailable, "stm32c5x.cfg");
            const oversized = write(cubeRoot, "build/large.ioc2", "x".repeat(targets.MAX_PROJECT_FILE_BYTES + 1));
            assert.strictEqual(
                (await autoDetect.detectWorkspace(v, { ioc: oversized, detectProbe: noProbe })).mcu,
                "stm32c5x.cfg"
            );
            fs.rmSync(cubeRoot, { recursive: true });
        });
        await scenario(
            "project.discover uses probe-rs catalog without probing OpenOCD when probe-rs is active",
            async () => {
                const nativeRoot = path.join(root, "probe-rs-project");
                const ioc = write(nativeRoot, "app.ioc", "Mcu.CPN=STM32H750VBT6\n");
                const armElf = write(nativeRoot, "build/app.elf", elfHeader(40), 100);
                const v = fakeVscode(nativeRoot);
                v.workspace.workspaceFolders = [{ uri: { fsPath: nativeRoot } }];
                v.workspace.getConfiguration = () => ({ get: (_k, fallback) => fallback });
                const state = new Map();
                const host = {
                    _context: { workspaceState: state },
                    _commandContext: () => ({ cwd: nativeRoot }),
                    _samplingConfiguration: { status: () => ({ backend: "probe-rs" }) },
                    _availableOpenOcdScripts: async () =>
                        assert.fail("probe-rs project.discover must not probe OpenOCD"),
                    _nativeSamplingService: {
                        listChips: async () => [
                            {
                                name: "STM32H750VB",
                                family: "STM32H7",
                                core: "armv7em",
                                packageVariants: ["STM32H750VBTx"]
                            }
                        ]
                    },
                    _connectedProbes: {
                        scan: async () => ({
                            available: true,
                            devices: [{ id: "p1", family: "stlink", serial: "ST-1" }]
                        })
                    }
                };
                host._cubemxConfiguration = new CubeMxConfiguration({ context: host._context, vscode: v });
                host._agentOps = new AgentOperations(host, { vscode: v, ManagedOpenOcdSession: null });
                const result = await createAgentRoutes(host)["project.discover"]();
                assert.strictEqual(result.backend, "probe-rs");
                assert.strictEqual(result.iocPath, ioc);
                assert.strictEqual(result.elf, armElf);
                assert.strictEqual(result.probeRsChip, "STM32H750VB");
                assert.deepStrictEqual(result.probeRsChipCandidates, ["STM32H750VB"]);
                assert.strictEqual(result.mcu, "");
                assert.strictEqual(result.debugger, "stlink.cfg");
                assert.deepStrictEqual(result.probeCandidates, ["stlink.cfg"]);
                fs.rmSync(nativeRoot, { recursive: true });
            }
        );
        await scenario(
            "Recognize HPMicro projects without misidentifying them as ESP32 and match available HPM scripts",
            async () => {
                const hpmRoot = path.join(root, "hpm6750-app");
                const cmake = write(
                    hpmRoot,
                    "CMakeLists.txt",
                    [
                        "cmake_minimum_required(VERSION 3.13)",
                        "set(BOARD hpm6750evk2)",
                        "find_package(hpm-sdk REQUIRED HINTS $ENV{HPM_SDK_BASE})",
                        "project(hello_world)"
                    ].join("\n")
                );
                // Nested middleware mentioning esp32 must never hijack an HPM project.
                write(
                    hpmRoot,
                    "middleware/esp_hosted_mcu/CMakeLists.txt",
                    "set(IDF_TARGET esp32)\nadd_definitions(-DESP32)\n"
                );
                const riscvElf = write(hpmRoot, "build/demo.elf", elfHeader(243), 100);
                write(hpmRoot, "tools/other.elf", elfHeader(40), 200);
                const v = fakeVscode(hpmRoot);

                // Bundled OpenOCD without HPM scripts leaves MCU empty (never esp32.cfg) and still picks RISC-V ELF.
                const bundled = await autoDetect.detectWorkspace(v, {
                    detectProbe: noProbe,
                    mcu: "esp32.cfg",
                    targets: ["stm32f4x.cfg", "esp32.cfg"]
                });
                assert.strictEqual(bundled.mcu, "");
                assert.strictEqual(bundled.mcuUnavailable, "");
                assert.deepStrictEqual(bundled.mcuCandidates, []);
                assert.strictEqual(bundled.mcuSource, cmake);
                assert.strictEqual(bundled.elf, riscvElf);

                const board = await autoDetect.detectWorkspace(v, {
                    detectProbe: noProbe,
                    targets: require("../src/services/targetCatalog").MCU_CORE_LIST
                });
                assert.strictEqual(board.mcu, "hpmicro/hpm6750evk2.cfg");
                assert.deepStrictEqual(board.mcuCandidates, [board.mcu]);
                assert.strictEqual(board.elf, riscvElf);

                // Custom OpenOCD with a matching single HPM script selects it automatically.
                const single = await autoDetect.detectWorkspace(v, {
                    detectProbe: noProbe,
                    targets: ["stm32f4x.cfg", "esp32.cfg", "hpm6750-single-core.cfg"]
                });
                assert.strictEqual(single.mcu, "hpm6750-single-core.cfg");
                assert.strictEqual(single.elf, riscvElf);

                // Multiple matching HPM scripts are offered as candidates instead of guessing.
                const multi = await autoDetect.detectWorkspace(v, {
                    detectProbe: noProbe,
                    targets: ["esp32.cfg", "hpm6750-dual-core.cfg", "hpm6750-single-core.cfg"]
                });
                assert.strictEqual(multi.mcu, "");
                assert.deepStrictEqual(multi.mcuCandidates, ["hpm6750-dual-core.cfg", "hpm6750-single-core.cfg"]);

                // HPM5361 matches a series script such as hpmicro/hpm5300.cfg.
                write(hpmRoot, "CMakeLists.txt", "set(BOARD hpm5361evk)\nfind_package(hpm-sdk REQUIRED)\n");
                const series = await autoDetect.detectWorkspace(v, {
                    detectProbe: noProbe,
                    targets: ["esp32.cfg", "hpmicro/hpm5300.cfg"]
                });
                assert.strictEqual(series.mcu, "hpmicro/hpm5300.cfg");
                assert.strictEqual(targets.targetArch("hpmicro/hpm5300.cfg"), "riscv");

                // Generic hpm-sdk root CMake without BOARD still suppresses nested esp32 references.
                write(hpmRoot, "CMakeLists.txt", "find_package(hpm-sdk REQUIRED)\nproject(app)\n");
                const genericSdk = await autoDetect.detectWorkspace(v, {
                    detectProbe: noProbe,
                    targets: ["esp32.cfg", "hpmicro/hpm5300.cfg"]
                });
                assert.strictEqual(genericSdk.mcu, "");
                assert.strictEqual(genericSdk.mcuUnavailable, "");
                assert.strictEqual(genericSdk.elf, riscvElf);
                fs.rmSync(hpmRoot, { recursive: true });
            }
        );
        await scenario("Recognize CH32V RISC-V projects and pair their RISC-V ELF", async () => {
            const ch32Root = path.join(root, "ch32v307-app");
            write(ch32Root, "CMakeLists.txt", "set(MCU CH32V307VCT6)\nproject(ch32v_demo)\n");
            const riscvElf = write(ch32Root, "build/ch32v_demo.elf", elfHeader(243), 100);
            write(ch32Root, "build/other_arm.elf", elfHeader(40), 200);
            const v = fakeVscode(ch32Root);
            assert.strictEqual(targets.targetArch("ch32v30x.cfg"), "riscv");
            const detected = await autoDetect.detectWorkspace(v, {
                detectProbe: noProbe,
                targets: ["stm32f4x.cfg", "esp32c3.cfg"]
            });
            assert.strictEqual(detected.mcu, "");
            assert.strictEqual(detected.elf, riscvElf);
            fs.rmSync(ch32Root, { recursive: true });
        });
        await scenario("Read the CubeMX part number and match exact probe-rs targets or package variants", async () => {
            const project = write(
                root,
                "native/model.IOC",
                "Mcu.Name=STM32H750VBTx\nMcu.CPN=stm32h750vbt6\nMcu.UserName=STM32H750VBTx\n"
            );
            const match = autoDetect.matchingProbeRsChips;
            const target = { name: "STM32H750VB", packageVariants: ["STM32H750VBTx"] };
            const other = { name: "STM32H750ZB", packageVariants: ["STM32H750ZBTx"] };
            const [model] = await autoDetect.cubeMxChipModels(project);
            assert.strictEqual(model, "STM32H750VBT6");
            assert.deepStrictEqual(match(model, [target, other]), [target]);
            assert.deepStrictEqual(match("STM32H750VB", [target, other]), [target]);
            assert.deepStrictEqual(match("STM32H750VBTX", [target, other]), [target]);
            assert.deepStrictEqual(match("STM32H750", [target, other]), []);
            assert.deepStrictEqual(match("STM32H750VBT6", [{ name: target.name }]), []);
            assert.strictEqual(match(model, [target, { ...target, name: other.name }]).length, 2);
            assert.strictEqual(match(model, [target, target]).length, 2);
            const legacy = write(root, "native/legacy.ioc", "Mcu.UserName=STM32H750VBTx");
            assert.deepStrictEqual(await autoDetect.cubeMxChipModels(legacy), ["STM32H750VBTX"]);
            const oversized = write(root, "native/oversized.ioc", "x".repeat(targets.MAX_PROJECT_FILE_BYTES + 1));
            assert.deepStrictEqual(await autoDetect.cubeMxChipModels(oversized), []);
            fs.rmSync(path.dirname(project), { recursive: true });
        });
        const now = Date.now() / 1000;
        write(root, "app/app.ioc", "Mcu.UserName=STM32F407VGTx\n", now - 50);
        write(root, "app/STM32F407VGTX_FLASH.ld", "/* migrated from stm32f103 */", now - 50);
        write(root, "app/build/CMakeFiles/cmTC.elf", elfHeader(40), now);
        const appElf = write(root, "app/build/app.elf", elfHeader(40), now - 20);
        write(root, "vendor/blob/prebuilt.axf", elfHeader(40), now - 10);
        write(root, "tools/notes.out", "plain text output", now);
        write(root, "build/generated.ioc", "Mcu.UserName=STM32F030F4Px\n", now);
        const keilImage = write(root, "keil/Objects/fw.axf", elfHeader(243), now - 5);

        const vscode = fakeVscode(root);
        const images = await autoDetect.elfImages(vscode);
        assert(!images.some((image) => image.file.endsWith("notes.out")), "non-ELF .out files are ignored");
        assert(
            images.some((image) => image.file === keilImage),
            "Keil .axf images are candidates"
        );
        const detected = await autoDetect.detectWorkspace(vscode, { detectProbe: noProbe });
        assert.strictEqual(detected.mcu, "stm32f4x.cfg");
        assert.strictEqual(detected.elf, appElf, "the image under the detected project wins over newer images");
        // OpenOCD without the script: the detected target is reported but not configured.
        const missing = await autoDetect.detectWorkspace(vscode, { detectProbe: noProbe, targets: ["stm32f1x.cfg"] });
        assert.strictEqual(missing.mcu, "");
        assert.strictEqual(missing.mcuUnavailable, "stm32f4x.cfg");
        const filteredProbe = await autoDetect.detectWorkspace(vscode, {
            detectProbe: async () => ({ probe: "", candidates: ["stlink.cfg", "xds110.cfg"], notes: [] }),
            interfaces: ["stlink.cfg"]
        });
        assert.strictEqual(filteredProbe.debugger, "stlink.cfg");

        // MCP flash preflight infers the same target and image.
        const preflightTarget = flashCommon.inferTargetDetails(root);
        assert.strictEqual(preflightTarget.target, "stm32f4x.cfg");
        assert.strictEqual(
            flashCommon.findNewestElf(root, { target: preflightTarget.target, projectDir: preflightTarget.projectDir }),
            appElf
        );

        // Keil/IAR images are accepted configuration values; other extensions are not.
        const state = new Map();
        const store = new ConfigurationStore({
            vscode: {
                workspace: {
                    workspaceFolders: [{ uri: { fsPath: root } }],
                    getConfiguration: () => ({ get: (_key, value) => value, update: async () => {} })
                },
                ConfigurationTarget: { Workspace: 2 }
            },
            context: { workspaceState: { get: (key) => state.get(key), update: async (k, v) => state.set(k, v) } },
            cacheKeys: { elfPath: "mcu.elfPath", debugger: "mcu.debugger", mcuCore: "mcu.mcuCore", svdPath: "svd" },
            cleanPath: (value) => value,
            isSafeCfg: () => true,
            onChanged: async () => {}
        });
        await store.update({ elf: "keil/Objects/fw.axf" });
        assert.strictEqual(state.get("mcu.elfPath"), keilImage);
        await assert.rejects(store.update({ elf: "tools/notes.txt" }), (error) =>
            ["INVALID_FILE_TYPE", "FILE_NOT_FOUND"].includes(error.code)
        );
        write(root, "tools/notes.txt", "x");
        await assert.rejects(store.update({ elf: "tools/notes.txt" }), { code: "INVALID_FILE_TYPE" });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }

    // CubeIDE Debug/Release layout: the older Debug image with .debug_info is detected over a
    // Release image built a second later without it.
    const buildRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auto-detect-dwarf-")));
    try {
        const now = Date.now() / 1000;
        write(buildRoot, "F407_car/F407_car.ioc", "Mcu.UserName=STM32F407VGTx\n", now - 50);
        const debugImage = write(
            buildRoot,
            "F407_car/build/Debug/F407_car.elf",
            elfWithSections(40, [{ name: ".text" }, { name: ".debug_info" }]),
            now - 1
        );
        const releaseImage = write(
            buildRoot,
            "F407_car/build/Release/F407_car.elf",
            elfWithSections(40, [{ name: ".text" }, { name: ".ARM.attributes" }]),
            now
        );
        const placeholder = write(
            buildRoot,
            "F407_car/build/Nobits/F407_car.elf",
            elfWithSections(40, [{ name: ".debug_info", type: 8 }]),
            now
        );
        const truncated = write(buildRoot, "F407_car/build/Truncated/F407_car.elf", elfHeader(40).subarray(0, 40), now);
        const vscode = fakeVscode(buildRoot);
        const byFile = new Map((await autoDetect.elfImages(vscode)).map((image) => [image.file, image]));
        assert.strictEqual(byFile.get(debugImage).dwarf, true);
        assert.strictEqual(byFile.get(releaseImage).dwarf, false);
        assert.strictEqual(byFile.get(placeholder).dwarf, false, "an SHT_NOBITS .debug_info carries no DWARF");
        assert.strictEqual(byFile.get(truncated).dwarf, undefined, "a header too short to check stays unknown");
        fs.rmSync(truncated);
        const detected = await autoDetect.detectWorkspace(vscode, { detectProbe: noProbe });
        assert.strictEqual(detected.elf, debugImage);
    } finally {
        fs.rmSync(buildRoot, { recursive: true, force: true });
    }

    // runAutoDetect: busy sessions skip connection fields without a partial write or error;
    // forced detection prompts for ambiguous targets and applies the user's .ioc.
    let detectOptions;
    let detectedProbe = { debugger: "stlink.cfg", probeCandidates: ["stlink.cfg"] };
    const picks = [];
    const Provider = loadProvider(
        {
            window: {
                showInformationMessage() {},
                showWarningMessage() {},
                showQuickPick: async (items) => {
                    picks.push(items);
                    return items[1];
                }
            },
            workspace: { getConfiguration: () => ({ get: (_key, value) => value }) }
        },
        {
            "./autoDetect": {
                detectWorkspace: async (_vscode, options) => {
                    detectOptions = options;
                    return {
                        elf: "/w/app.elf",
                        mcu: "",
                        mcuCandidates: ["stm32f0x.cfg", "stm32f4x.cfg"],
                        ...detectedProbe
                    };
                }
            }
        }
    );
    const provider = Object.create(Provider.prototype);
    const workspace = new Map();
    let refreshed = 0;
    provider._context = {
        workspaceState: { get: (key) => workspace.get(key) || "", update: async (k, v) => workspace.set(k, v) }
    };
    provider._debugBridge = { hasAnySession: false };
    provider._sampling.session = { active: true };
    provider._connectedProbes.assertDriverIdle = () => {};
    provider._cubemxConfiguration = { detectIoc: async ({ interactive }) => (interactive ? "/w/app/app.ioc" : "") };
    provider._elfView.refreshBindings = async () => refreshed++;
    provider._connectedProbes.refresh = async () => null;
    provider.updateView = async () => {};
    provider._t = (key) => key;
    await provider.runAutoDetect(false);
    assert.strictEqual(workspace.get("mcu.elfPath"), "/w/app.elf");
    assert.strictEqual(refreshed, 1, "an automatically selected ELF is bound immediately");
    assert(!workspace.has("mcu.debugger") && !workspace.has("mcu.mcuCore"), "busy sessions keep connection settings");
    assert.strictEqual(detectOptions.ioc, "");
    await assert.rejects(provider.runAutoDetect(true), { code: "PROBE_CONFIGURATION_BUSY" });
    provider._sampling.session = null;
    await provider.runAutoDetect(true);
    assert.strictEqual(detectOptions.ioc, "/w/app/app.ioc", "the selected .ioc decides the target");
    assert.deepStrictEqual(picks.at(-1), ["stm32f0x.cfg", "stm32f4x.cfg"]);
    assert.strictEqual(workspace.get("mcu.mcuCore"), "stm32f4x.cfg");
    assert.strictEqual(workspace.get("mcu.debugger"), "stlink.cfg");

    // Several probe types: nothing prompts for one; a forced detection opens the connected probe list, where
    // picking a device also sets its interface script.
    let reveals = 0;
    provider._connectedProbes.reveal = () => reveals++;
    detectedProbe = { debugger: "", probeCandidates: ["stlink.cfg", "jlink.cfg"] };
    workspace.delete("mcu.debugger");
    const picksBefore = picks.length;
    await provider.runAutoDetect(false);
    assert.strictEqual(reveals, 0, "background detection does not open the list");
    await provider.runAutoDetect(true);
    assert.strictEqual(reveals, 1);
    assert(
        picks.slice(picksBefore).every((items) => !items.includes("jlink.cfg")),
        "probe types are not offered in a VS Code picker"
    );
    assert(!workspace.has("mcu.debugger"), "no interface script is guessed");

    console.log("Auto-detect tests passed");
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
