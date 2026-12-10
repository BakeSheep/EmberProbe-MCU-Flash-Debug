"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Document, parseDocument, isMap, isSeq, isScalar } = require("yaml");
const GD32 = ["GD32F10x", "GD32F1x0", "GD32F3x0", "GD32F30x", "GD32F4xx"];
const UPSTREAM_FIXES = ["STM32U3", "STM32U5", "AT32F4", "STM32WL"];
const BANK1 = 0x08080000;
const FLASH = 0x08000000;
const RAM = 0x20000000;
const STM32U5_FX_2M = new Set(["STM32U5F7VI", "STM32U5F9VI", "STM32U5F9ZI"]);
const STM32WLE_64K = new Set(["STM32WLE4C8", "STM32WLE4J8", "STM32WLE5C8", "STM32WLE5J8"]);

function readTarget(file) {
    const doc = parseDocument(fs.readFileSync(file, "utf8"));
    if (doc.errors.length) throw doc.errors[0];
    return doc;
}

function variants(doc) {
    const variants = doc.get("variants", true);
    assert(isSeq(variants) && variants.items.every(isMap), "Invalid probe-rs target variants");
    return variants.items;
}

function internalFlash(chip) {
    const memoryMap = chip.get("memory_map", true);
    assert(isSeq(memoryMap));
    const bank = memoryMap.items.find((region) => isMap(region) && region.getIn(["range", "start"]) === 0x08000000);
    assert(isMap(bank) && bank.tag === "!Nvm");
    return { memoryMap, bank };
}

function fixGd32F3x0(doc) {
    for (const chip of variants(doc)) {
        const cores = chip.get("cores", true);
        assert(isSeq(cores) && cores.items.length === 2 && cores.items.every(isMap));
        assert.deepEqual(cores.items[0].toJSON(), cores.items[1].toJSON());
        cores.items.pop();
    }
    // These 128 KiB order codes postdate the upstream catalog entries.
    const chips = variants(doc);
    const template = chips.find((chip) => chip.get("name") === "GD32F350CB");
    assert(template);
    const list = doc.get("variants", true);
    assert(isSeq(list));
    for (const name of ["GD32F310CB", "GD32F350KB"]) {
        assert(!chips.some((chip) => chip.get("name") === name));
        const chip = template.clone();
        chip.set("name", name);
        list.add(chip);
    }
}

function fixGd32DualBank(doc, upstream, name, series) {
    const algorithms = doc.get("flash_algorithms", true);
    assert(isSeq(algorithms));
    const extraDensity = algorithms.items.find((item) => isMap(item) && item.get("name") === upstream);
    assert(isMap(extraDensity));
    const fixed = extraDensity.clone();
    fixed.set("name", name);
    const sectors = fixed.getIn(["flash_properties", "sectors"], true);
    assert(isSeq(sectors));
    assert.deepEqual(sectors.toJSON(), [{ size: 2048, address: 0 }]);
    sectors.add(doc.createNode({ size: 4096, address: BANK1 - FLASH }));
    algorithms.add(fixed);
    for (const chip of variants(doc)) {
        const chipName = chip.get("name");
        assert(typeof chipName === "string");
        if (!series.test(chipName)) continue;
        const { memoryMap, bank } = internalFlash(chip);
        const end = bank.getIn(["range", "end"]);
        assert(typeof end === "number" && end > BANK1);
        const secondBank = bank.clone();
        bank.setIn(["range", "end"], BANK1);
        secondBank.setIn(["range", "start"], BANK1);
        secondBank.set("name", "FLASH_BANK1");
        if (secondBank.has("access")) secondBank.setIn(["access", "boot"], false);
        memoryMap.items.splice(memoryMap.items.indexOf(bank) + 1, 0, secondBank);
        chip.set("flash_algorithms", doc.createNode([name]));
    }
}

function nvmRegion(chip, name) {
    const memoryMap = chip.get("memory_map", true);
    assert(isSeq(memoryMap));
    const region = memoryMap.items.find((entry) => isMap(entry) && entry.tag === "!Nvm" && entry.get("name") === name);
    assert(isMap(region), `Missing !Nvm region ${name} on ${chip.get("name")}`);
    return region;
}

function fixStm32U3Banks(doc) {
    // Upstream probe-rs 0.32.0 placed STM32U3 BANK_2 at 0x08010000, overlapping BANK_1.
    // RM0487 and stm32u3xx_1m_0800 place BANK_2 immediately after BANK_1 (0x08040000 or 0x08080000).
    let fixed = 0;
    for (const chip of variants(doc)) {
        const bank1 = nvmRegion(chip, "BANK_1");
        const bank2 = nvmRegion(chip, "BANK_2");
        const start = bank1.getIn(["range", "start"]);
        const end = bank1.getIn(["range", "end"]);
        assert(start === FLASH && typeof end === "number" && end > start);
        const size = end - start;
        assert.equal(bank2.getIn(["range", "start"]), 0x08010000);
        assert.equal(bank2.getIn(["range", "end"]), 0x08010000 + size);
        bank2.setIn(["range", "start"], end);
        bank2.setIn(["range", "end"], end + size);
        fixed += 1;
    }
    assert(fixed > 0, "No STM32U3 variants updated");
}

function fixStm32U5Fx2mBanks(doc) {
    // RM0456 and stm32u5fx_2m_0800 place 2 MiB STM32U5Fx BANK_2 at 0x08100000..0x08200000.
    const seen = new Set();
    for (const chip of variants(doc)) {
        const name = chip.get("name");
        assert(typeof name === "string");
        if (!STM32U5_FX_2M.has(name)) continue;
        const algorithms = chip.get("flash_algorithms", true);
        assert(isSeq(algorithms) && algorithms.toJSON().includes("stm32u5fx_2m_0800"));
        const bank1 = nvmRegion(chip, "BANK_1");
        const bank2 = nvmRegion(chip, "BANK_2");
        assert.equal(bank1.getIn(["range", "start"]), FLASH);
        assert.equal(bank1.getIn(["range", "end"]), 0x08100000);
        assert.equal(bank2.getIn(["range", "start"]), 0x08200000);
        assert.equal(bank2.getIn(["range", "end"]), 0x08300000);
        bank2.setIn(["range", "start"], 0x08100000);
        bank2.setIn(["range", "end"], 0x08200000);
        seen.add(name);
    }
    assert.equal(seen.size, STM32U5_FX_2M.size, "Missing expected STM32U5Fx 2M variants");
}

function fixAt32F437Zdt7(doc) {
    const algorithms = doc.get("flash_algorithms", true);
    assert(isSeq(algorithms) && algorithms.items.some((item) => isMap(item) && item.get("name") === "at32f435_448"));
    const chip = variants(doc).find((entry) => entry.get("name") === "AT32F437ZDT7");
    assert(chip, "Missing AT32F437ZDT7 variant");
    const flash = nvmRegion(chip, "IROM1");
    assert.equal(flash.getIn(["range", "start"]), FLASH);
    assert.equal(flash.getIn(["range", "end"]), 0x08070000);
    const assigned = chip.get("flash_algorithms", true);
    assert(isSeq(assigned));
    const names = assigned.toJSON();
    const index = names.indexOf("at32f435_256");
    assert(index >= 0, "Unexpected flash algorithms on AT32F437ZDT7");
    names[index] = "at32f435_448";
    chip.set("flash_algorithms", doc.createNode(names));
}

function fixStm32Wle64k(doc) {
    // 64 KiB STM32WLEx parts have 20 KiB SRAM (0x20000000..0x20005000), so they require
    // stm32wlxx_cm4 (load_address 0x20000020) rather than stm32wlexx_128 (0x20008020).
    const algorithms = doc.get("flash_algorithms", true);
    assert(isSeq(algorithms) && algorithms.items.some((item) => isMap(item) && item.get("name") === "stm32wlxx_cm4"));
    const seen = new Set();
    for (const chip of variants(doc)) {
        const name = chip.get("name");
        assert(typeof name === "string");
        if (!STM32WLE_64K.has(name)) continue;
        const cores = chip.get("cores", true);
        assert(isSeq(cores) && cores.items.length === 1);
        const bank1 = nvmRegion(chip, "BANK_1");
        assert.equal(bank1.getIn(["range", "start"]), FLASH);
        assert.equal(bank1.getIn(["range", "end"]), 0x08010000);
        const assigned = chip.get("flash_algorithms", true);
        assert(assigned === undefined || (isSeq(assigned) && assigned.items.length === 0));
        chip.set("flash_algorithms", doc.createNode(["stm32wlxx_cm4"]));
        seen.add(name);
    }
    assert.equal(seen.size, STM32WLE_64K.size, "Missing expected STM32WLE 64 KiB variants");
}

function apm32Target(source, destination, flashTargets) {
    const families = JSON.parse(fs.readFileSync(path.join(source, "APM32_Series.json"), "utf8"));
    const flashAlgorithms = JSON.parse(fs.readFileSync(path.join(source, "APM32-flash.json"), "utf8"));
    const flash = new Map(
        flashTargets.flatMap(({ algorithm, kib, chips }) =>
            chips.filter((chip) => chip.startsWith("APM32")).map((chip) => [chip, { algorithm, kib }])
        )
    );
    const doc = new Document({ name: "APM32 Series", manufacturer: { id: 0x23, cc: 11 }, variants: [] });
    const variantList = doc.get("variants", true);
    assert(isSeq(variantList));
    for (const { series, core, extraRam, flashStart = FLASH, layouts } of families) {
        for (const { kib, ramKib, parts } of layouts) {
            for (const part of parts) {
                const name = series + part;
                const enabled = flash.get(name);
                if (enabled) {
                    assert.equal(kib, enabled.kib, `Inconsistent APM32 Flash capacity for ${name}`);
                    assert.equal(flashStart, FLASH, `Unsupported Flash base for ${name}`);
                }
                const memory = [
                    { type: "!Nvm", name: "FLASH", start: flashStart, size: kib, boot: true },
                    { type: "!Ram", name: "SRAM", start: RAM, size: ramKib }
                ];
                if (extraRam) memory.push({ ...extraRam, type: "!Ram" });
                const chip = doc.createNode({
                    name,
                    cores: [{ name: "main", type: core, core_access_options: { ap: 0 } }],
                    memory_map: memory.map(({ name, start, size, boot }) => ({
                        name,
                        range: { start, end: start + size * 1024 },
                        cores: ["main"],
                        ...(boot ? { access: { write: false, boot } } : {})
                    })),
                    flash_algorithms: enabled ? [enabled.algorithm] : []
                });
                const access = chip.getIn(["cores", 0, "core_access_options"], true);
                assert(isMap(access));
                access.tag = "!Arm";
                const ap = access.get("ap", true);
                assert(isScalar(ap));
                ap.tag = "!v1";
                const memoryMap = chip.get("memory_map", true);
                assert(isSeq(memoryMap) && memoryMap.items.every(isMap));
                for (const [index, region] of memoryMap.items.entries()) {
                    region.tag = memory[index].type;
                }
                variantList.add(chip);
                flash.delete(name);
            }
        }
    }
    assert.equal(flash.size, 0, "APM32 Flash table refers to an unknown target");
    doc.set("flash_algorithms", doc.createNode(flashAlgorithms));
    fs.writeFileSync(path.join(destination, "APM32_Series.yaml"), stringifyTarget(doc));
}

function stringifyTarget(doc) {
    // yaml emits quoted scalars for unknown tags. probe-rs expects a tagged integer for the AP.
    return doc.toString().replace(/(^\s*ap: !v1 )"(\d+)"/gm, "$1$2");
}

function addAliases(doc, aliases) {
    const seen = new Set();
    for (const chip of variants(doc)) {
        const name = chip.get("name");
        assert(typeof name === "string");
        if (!Object.hasOwn(aliases, name)) continue;
        const existing = chip.get("package_variants", true);
        assert(existing === undefined || isSeq(existing), `Invalid package variants for ${name}`);
        chip.set("package_variants", doc.createNode([...new Set([...(existing?.toJSON() || []), ...aliases[name]])]));
        seen.add(name);
    }
    return seen;
}

function prepareTargets(root, staging) {
    const source = path.join(root, "resources", "probe-rs-targets");
    const destination = path.join(staging, "targets");
    const flashTargets = JSON.parse(fs.readFileSync(path.join(root, "src/hardware/native-flash-targets.json"), "utf8"));
    const aliases = JSON.parse(fs.readFileSync(path.join(source, "package-variants.json"), "utf8"));
    for (const layout of flashTargets.filter(({ profile }) => /^(?:gd32|ch32|apm32)/.test(profile))) {
        for (const [orderCode, chip] of Object.entries(layout.aliases || {})) {
            (aliases[chip] ??= []).push(orderCode);
        }
    }
    for (const file of fs
        .readdirSync(source)
        .filter((entry) => entry.endsWith(".yaml"))
        .sort())
        fs.copyFileSync(path.join(source, file), path.join(destination, file));
    apm32Target(source, destination, flashTargets);
    for (const name of [...GD32, "CH32F1", "APM32", ...UPSTREAM_FIXES]) {
        const file = path.join(destination, `${name}_Series.yaml`);
        const doc = readTarget(file);
        if (name === "GD32F3x0") fixGd32F3x0(doc);
        if (name === "GD32F10x") fixGd32DualBank(doc, "gd32f10x_xd", "gd32f10x_dual", /^GD32F10[13][A-Z][FGIK]$/);
        if (name === "GD32F30x") fixGd32DualBank(doc, "gd32f30x_xd", "gd32f303_dual", /^GD32F303[A-Z][GIK]$/);
        if (name === "GD32F4xx") fixGd32DualBank(doc, "gd32f403", "gd32f403_dual", /^GD32F403[A-Z][GIK]$/);
        if (name === "STM32U3") fixStm32U3Banks(doc);
        if (name === "STM32U5") fixStm32U5Fx2mBanks(doc);
        if (name === "AT32F4") fixAt32F437Zdt7(doc);
        if (name === "STM32WL") fixStm32Wle64k(doc);
        for (const key of addAliases(doc, aliases)) delete aliases[key];
        fs.writeFileSync(file, stringifyTarget(doc));
    }
    assert.deepEqual(aliases, {}, "Unknown probe-rs target in package variants");
}

module.exports = { prepareTargets };
