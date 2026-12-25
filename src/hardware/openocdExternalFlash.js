"use strict";

const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { quoteTclWord } = require("./openocdFlash");
const { targetCheckCommand } = require("../chip/targetIdentity");
const { flashSizeBaseForTarget } = require("../chip/rules");
const { invalid } = require("../services/deploymentPlan");
const { LAYOUT, BASE, SIZE, inspectStldr, supportsLayout } = require("./stldrInfo");

function snapshotFile(directory, name, expected, limit) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !stat.size || stat.size > limit) throw invalid("deployment.changed");
    const bytes = fs.readFileSync(file);
    if (createHash("sha256").update(bytes).digest("hex") !== expected) throw invalid("deployment.changed");
    return { word: quoteTclWord(file.replace(/\\/g, "/")), bytes };
}

// Never use program/verify_image for this layout. RAM symbols are not a
// physical image, and verify_bank invokes the loader's Read implementation.
function externalCommands(snapshot, target, connection) {
    const { identity, ranges } = connection.deployment;
    const { layout, uid, bytes, sha256, binSha256, sector } = identity.external;
    if (
        layout !== LAYOUT ||
        target !== "stm32h7x.cfg" ||
        identity.target !== "STM32H750VB" ||
        connection.targetCheck ||
        connection.openocdFlashPreset ||
        !/^[A-F0-9]{24}$/.test(uid) ||
        /^(0{24}|F{24})$/.test(uid)
    )
        throw invalid("deployment.externalBackend");
    const directory = path.dirname(snapshot);
    const loader = snapshotFile(directory, "external.stldr", sha256, 16 * 1024 * 1024);
    const bin = snapshotFile(directory, "application.bin", binSha256, SIZE);
    const info = inspectStldr(loader.bytes);
    const sectors = Math.ceil(bytes / sector);
    if (
        !supportsLayout(info) ||
        sector !== info.sector ||
        bytes !== bin.bytes.length ||
        JSON.stringify(ranges) !== JSON.stringify([[BASE, BASE + bytes]]) ||
        JSON.stringify(identity.eraseRanges) !== JSON.stringify([[BASE, BASE + sectors * sector]])
    )
        throw invalid("deployment.changed");
    return [
        "flash bank ep.external stldr 0 0 1 1 stm32h7x.cpu0",
        "stldr set_loader ep.external " + loader.word,
        "init",
        targetCheckCommand(target),
        'if {[target current] ne "stm32h7x.cpu0" || ' +
            `[dict get $_ep_target_id uid] ne "${uid}" || ` +
            '[_ep_target_key cpuid [dict get $_ep_target_id cpuid]] ne "410FC270" || ' +
            '[_ep_target_key idcode [dict get $_ep_target_id idcode]] ne "00000450" || ' +
            `[read_memory 0x${flashSizeBaseForTarget(target).toString(16)} 16 1] != 128} { error {Unexpected STM32H750 identity or capacity} }; ` +
            "flash probe ep.external; set bank [lindex [flash list] end]; " +
            'if {[dict get $bank target] ne [target current] || [dict get $bank name] ne "ep.external" || ' +
            '[dict get $bank driver] ne "stldr" || [dict get $bank base] != 0x90000000 || ' +
            "[dict get $bank size] != 0x1000000} { error {Unexpected external Flash bank} }; echo EP_DEPLOYMENT_OK; " +
            "echo EP_FLASH_STAGE=reset_init; reset init; echo EP_FLASH_STAGE=program; " +
            `flash erase_sector ep.external 0 ${sectors - 1}; flash write_bank ep.external ${bin.word} 0; ` +
            `echo EP_FLASH_STAGE=verify; flash verify_bank ep.external ${bin.word} 0; ` +
            "echo {** Verified OK **}; poll off; reset run; echo EP_FLASH_STAGE=reset_run; shutdown"
    ];
}
module.exports = { externalCommands };
