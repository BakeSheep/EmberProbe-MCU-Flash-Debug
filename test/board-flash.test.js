"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const {
    HPM_TARGETS,
    LPC_TARGETS,
    FM4_TARGETS,
    SIFIVE_TARGETS,
    hpmBoardTarget,
    flashAlternatives
} = require("../src/hardware/boardFlash");
const { MCU_CORE_LIST } = require("../src/services/targetCatalog");
const { targetArch } = require("../src/hardware/targetDetection");
const { requiresFlashBounds } = require("../src/hardware/openocdFlash");
const { buildOpenOcdProgramCommands } = require("../src/hardware/openocdFlashExec");

scenario("Only a literal board name can select an EVK layout", () => {
    const detect = (text) => hpmBoardTarget([{ file: "CMakeLists.txt", text }]);
    for (const cfg of HPM_TARGETS) {
        const board = cfg.slice("hpmicro/".length, -4);
        assert.strictEqual(detect(`set(BOARD "${board.toUpperCase()}")`), cfg);
    }
    for (const text of [
        "set(HPM_SOC hpm6750)",
        "set(HPM_SOC hpm6280)\nset(BOARD hpm6750evk)",
        "set(BOARD hpm6750evk-custom)",
        "set(BOARD hpm6750evk${REV})",
        "set(BOARD hpm6750evk)\nset(BOARD hpm6750evk2)",
        "set(BOARD ../hpm6750evk)",
        "# set(BOARD hpm6750evk)"
    ])
        assert.strictEqual(detect(text), "");
    assert.strictEqual(hpmBoardTarget([{ file: "startup_test.s", text: "set(BOARD hpm5300evk)" }]), "");
});

scenario("Ignore CMake comments and quoted examples, and refuse conditional or unresolved board settings", () => {
    const detect = (text) => hpmBoardTarget([{ file: "CMakeLists.txt", text }]);
    const board = "set(BOARD hpm6750evk2)";
    for (const text of [
        "if(FALSE)\n" + board + "\nendif()",
        "if(NOT DEFINED BOARD)\n" + board + "\nendif()",
        "function(example)\n" + board + "\nendfunction()",
        "#[[\n" + board + "\n]]",
        "#[==[\n" + board + "\n]==]",
        'message("sample\n' + board + '\n")',
        "message([=[\n" + board + "\n]=])",
        "set(board hpm6750evk2)",
        board + "\nif(OTHER)\nset(BOARD ${ALT})\nendif()",
        board + "\nunset(BOARD)",
        board + "\nset(BOARD hpm6750evk CACHE STRING desc)",
        board + "\n#[[missing end"
    ])
        assert.strictEqual(detect(text), "", text);
    assert.strictEqual(
        detect("#[=[\nset(BOARD hpm6750evk)\n]=]\nIF(FLAG)\nmessage(hi)\nENDIF()\nSET(BOARD\n hpm6750evk2) # active"),
        "hpmicro/hpm6750evk2.cfg"
    );
});

scenario("Board targets share the catalog, ELF architecture and Flash bounds checks", () => {
    for (const cfg of [...HPM_TARGETS, ...LPC_TARGETS, ...FM4_TARGETS, ...SIFIVE_TARGETS]) {
        assert(MCU_CORE_LIST.includes(cfg), cfg);
        assert(requiresFlashBounds(cfg), cfg);
        assert.strictEqual(targetArch(cfg), LPC_TARGETS.includes(cfg) || FM4_TARGETS.includes(cfg) ? "arm" : "riscv");
        assert.deepStrictEqual(flashAlternatives(cfg), []);
    }
    assert.deepStrictEqual(flashAlternatives("hpmicro/hpm6750-dual-core.cfg"), [
        "hpmicro/hpm6750evk.cfg",
        "hpmicro/hpm6750evk2.cfg",
        "hpmicro/hpm6750evkmini.cfg"
    ]);
    assert.deepStrictEqual(flashAlternatives("hpmicro/hpm6280-single-core.cfg"), ["hpmicro/hpm6200evk.cfg"]);
    assert.deepStrictEqual(flashAlternatives("fm4.cfg"), FM4_TARGETS);
    assert.deepStrictEqual(flashAlternatives("fm4_mb9bf.cfg"), ["fm4_mb9bf568r.cfg"]);
    assert.deepStrictEqual(flashAlternatives("lpc4370.cfg"), ["lpc4370_spifi.cfg"]);
    for (const cfg of ["lpc4357.cfg", "custom/lpc4370.cfg", "hpmicro/hpm9999.cfg", "stm32f4x.cfg"]) {
        assert.deepStrictEqual(flashAlternatives(cfg), []);
        assert(!requiresFlashBounds(cfg));
    }
    const launch = { executable: process.execPath };
    assert.doesNotThrow(() => buildOpenOcdProgramCommands("test.elf", "lpc4350.cfg", {}, { launch }));
});
