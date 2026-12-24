"use strict";

// Each entry is a real target script in the packaged runtime. Keep the board identity in the
// selected target so changing the layout also changes the connection and Flash authorization.
const HPM_BOARDS = new Map([
    ["hpm5100", ["hpm5100evk"]],
    ["hpm5300", ["hpm5300evk", "hpm5301evklite"]],
    ["hpm5e00", ["hpm5e00evk"]],
    ["hpm6280", ["hpm6200evk"]],
    ["hpm6360", ["hpm6300evk"]],
    ["hpm6750", ["hpm6750evk", "hpm6750evk2", "hpm6750evkmini"]],
    ["hpm6880", ["hpm6800evk"]],
    ["hpm6e80", ["hpm6e00evk"]]
]);

const hpmTarget = (board) => `hpmicro/${board}.cfg`;
const HPM_TARGETS = Object.freeze([...HPM_BOARDS.values()].flat().map(hpmTarget));
const LPC_TARGETS = Object.freeze(["lpc1850_spifi.cfg", "lpc4350_spifi.cfg", "lpc4370_spifi.cfg"]);
const FM4_TARGETS = Object.freeze(["fm4_mb9bf568r.cfg", "fm4_s6e2ccaj0a.cfg"]);
const SIFIVE_TARGETS = Object.freeze(["sifive/hifive1.cfg", "sifive/hifive1-rev-b.cfg"]);

function boardArch(target) {
    if (HPM_TARGETS.includes(target) || SIFIVE_TARGETS.includes(target)) return "riscv";
    if (LPC_TARGETS.includes(target) || FM4_TARGETS.includes(target)) return "arm";
    return "";
}

// Only a literal, unambiguous BOARD assignment identifies a board. A chip, a prefix or a
// conditional choice between revisions cannot tell us the XPI wiring.
function hpmBoardTarget(sources, chips = []) {
    const devices = new Set(chips);
    const names = new Set();
    for (const { file, text } of sources) {
        if (!/(?:^|[\\/])CMakeLists\.txt$|\.cmake$/i.test(file)) continue;
        for (const match of String(text).matchAll(/^[ \t]*set\s*\(\s*HPM_SOC\s+"?(hpm[56][a-z0-9]{3})\b/gim))
            devices.add(match[1].toLowerCase());
        for (const match of String(text).matchAll(/^[ \t]*set\s*\(\s*BOARD\s+([^\r\n]*)/gim)) {
            const value = /^(?:"([a-z0-9]+)"|([a-z0-9]+))\s*\)/i.exec(match[1]);
            if (!value) return "";
            names.add((value[1] || value[2]).toLowerCase());
        }
    }
    if (names.size !== 1) return "";
    const [name] = names;
    const target = hpmTarget(name);
    if (!HPM_TARGETS.includes(target)) return "";
    for (const chip of devices) {
        const script = { hpm5151: "hpm5100", hpm5361: "hpm5300" }[chip] || chip;
        if (!HPM_BOARDS.get(script)?.includes(name)) return "";
    }
    return target;
}

function flashAlternatives(target) {
    const hpm = /^hpmicro\/(hpm[56][0-9a-z]{3})(?:-(?:single|dual)-core)?\.cfg$/.exec(target);
    if (hpm) return (HPM_BOARDS.get(hpm[1]) || []).map(hpmTarget);
    if (target === "fm4.cfg") return FM4_TARGETS;
    if (target === "fm4_mb9bf.cfg" || target === "fm4_s6e2cc.cfg")
        return FM4_TARGETS.filter((cfg) => cfg.startsWith(target.slice(0, -4)));
    return LPC_TARGETS.filter((cfg) => cfg.replace("_spifi", "") === target);
}

module.exports = {
    HPM_TARGETS,
    LPC_TARGETS,
    FM4_TARGETS,
    SIFIVE_TARGETS,
    boardArch,
    hpmBoardTarget,
    flashAlternatives
};
