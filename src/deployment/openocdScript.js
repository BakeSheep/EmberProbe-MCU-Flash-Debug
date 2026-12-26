"use strict";

const { quoteTclWord } = require("../hardware/openocdFlash");
const { targetCheckCommand } = require("../chip/targetIdentity");

const PRESERVE_WORK_AREA = "foreach _ep_target [target names] { $_ep_target configure -work-area-backup 1 }";

// Runtime Tcl guard: probes all internal flash banks of the active target, parses real sector
// boundaries from `flash info <bank> sectors`, confirms every internal image range falls inside
// a flash bank, and ensures no touched sector overlaps a protected bootloader region.
function buildInternalSectorGuard(internalRanges, protectedBoot) {
    const intervals = internalRanges.map(([start, end]) => `{${start} ${end}}`).join(" ");
    const guardStart = protectedBoot ? protectedBoot[0] : 0;
    const guardEnd = protectedBoot ? protectedBoot[1] : 0;
    return (
        "proc _ep_dep_check_internal {ranges bootStart bootEnd} { " +
        "set target [target current]; set banks {}; set sectors {}; " +
        "foreach bank [flash list] { " +
        'if {[dict get $bank target] ne $target || [dict get $bank name] eq "ep.external"} { continue }; ' +
        "set bname [dict get $bank name]; flash probe $bname }; " +
        "foreach bank [flash list] { " +
        'if {[dict get $bank target] ne $target || [dict get $bank name] eq "ep.external"} { continue }; ' +
        "set bname [dict get $bank name]; set base [dict get $bank base]; set size [dict get $bank size]; " +
        "if {$size <= 0} { continue }; lappend banks [list $base [expr {$base + $size}]]; " +
        "set cursor $base; set index 0; " +
        "set info [capture [list flash info $bname sectors]]; " +
        'foreach line [split $info "\\n"] { ' +
        "if {[regexp {#[ \\t]*([0-9]+):[ \\t]*(0x[0-9a-fA-F]+)[ \\t]*\\((0x[0-9a-fA-F]+)} $line -> sidx soff ssize]} { " +
        "set s0 [expr {$base + $soff}]; set s1 [expr {$s0 + $ssize}]; " +
        "if {$bootEnd > $bootStart && ($sidx != $index || $s0 != $cursor || $s1 <= $s0 || $s1 > $base + $size)} { echo EP_BOOTLOADER_GUARD_ERROR; error {Invalid Flash sector layout} }; " +
        "incr index; set cursor $s1; lappend sectors [list $bname $sidx $s0 $s1] } }; " +
        "if {$bootEnd > $bootStart && $cursor != $base + $size} { echo EP_BOOTLOADER_GUARD_ERROR; error {Incomplete Flash sector layout} } }; " +
        'if {![llength $banks]} { set msg "No internal Flash banks found for target"; echo "EP_FLASH_BOUNDS_ERROR $msg"; error $msg }; ' +
        'if {$bootEnd > $bootStart && ![llength $sectors]} { set msg "Unable to inspect internal Flash sector layout to protect bootloader"; echo "EP_BOOTLOADER_GUARD_ERROR $msg"; error $msg }; ' +
        "set banks [lsort -integer -index 0 $banks]; " +
        "foreach range $ranges { lassign $range next end; " +
        "foreach bank $banks { lassign $bank low high; if {$next >= $low && $next < $high} { set next $high }; if {$next >= $end} { break } }; " +
        'if {$next < $end} { set msg [format "Image address 0x%08X is outside internal Flash banks" $next]; echo "EP_FLASH_BOUNDS_ERROR $msg"; error $msg }; ' +
        "if {$bootEnd > $bootStart} { foreach sec $sectors { lassign $sec bname sidx s0 s1; " +
        "if {$s0 < $end && $s1 > [lindex $range 0] && $s0 < $bootEnd && $s1 > $bootStart} { " +
        'set msg [format "Sector %s #%d (0x%08X-0x%08X) overlaps protected bootloader 0x%08X-0x%08X" $bname $sidx $s0 [expr {$s1 - 1}] $bootStart [expr {$bootEnd - 1}]]; ' +
        'echo "EP_BOOTLOADER_GUARD_ERROR $msg"; error $msg } } } } }; ' +
        `_ep_dep_check_internal {${intervals}} ${guardStart} ${guardEnd}; echo EP_INTERNAL_GUARD_OK`
    );
}

// Ask the programming process to parse the exact staged files. A HEX input has
// already been converted to ELF segments or external BIN slices at this point.
const CHECK_IMAGE = String.raw`proc _ep_check_image {file offset format expected} {
    if {[catch {capture [list test_image $file $offset $format]} report]} {
        echo {EP_IMAGE_LAYOUT_ERROR Cannot parse staged image}; error {Invalid deployment image}
    }
    set index 0
    foreach line [split $report "\n"] {
        if {[string trim $line] eq "" || [regexp {^verified [0-9]+ bytes in } $line]} { continue }
        if {![regexp {^\s*address\s+(0x[0-9a-fA-F]+)\s+length\s+(0x[0-9a-fA-F]+)\s*$} $line -> addr len] ||
            $index >= [llength $expected]} {
            echo {EP_IMAGE_LAYOUT_ERROR Unexpected image layout}; error {Unexpected image layout}
        }
        lassign [lindex $expected $index] base size
        if {$addr != $base || $len != $size} {
            echo {EP_IMAGE_LAYOUT_ERROR Image address or length mismatch}; error {Deployment image mismatch}
        }
        incr index
    }
    if {!$index || $index != [llength $expected]} {
        echo {EP_IMAGE_LAYOUT_ERROR Incomplete image layout}; error {Incomplete deployment image}
    }
}`;

function imagePreflight(staged) {
    const commands = [CHECK_IMAGE];
    if (staged.internalElf) {
        const expected = staged.internalRanges.map(([start, end]) => `{${start} ${end - start}}`).join(" ");
        commands.push(`_ep_check_image ${quoteTclWord(staged.internalElf.replace(/\\/g, "/"))} 0 elf {${expected}}`);
    }
    for (const slice of staged.external?.slices || []) {
        const start = staged.external.info.base + slice.bankOffset;
        if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(slice.size) ||
            slice.size <= 0 ||
            start !== slice.start ||
            start + slice.size !== slice.end ||
            slice.bankOffset < 0 ||
            slice.bankOffset + slice.size > staged.external.info.size
        )
            throw new Error("Invalid external image layout");
        const file = quoteTclWord(slice.file.replace(/\\/g, "/"));
        commands.push(`_ep_check_image ${file} 0x${start.toString(16)} bin {{${start} ${slice.size}}}`);
    }
    return commands.join("; ");
}

// Generic OpenOCD command sequence for internal bootloader+app, external .stldr app, or hybrid both.
function buildDeploymentOpenOcdCommands(staged, target, connection = {}) {
    const commands = [PRESERVE_WORK_AREA];
    const hasInternal = Boolean(staged.internalElf && staged.internalRanges?.length);
    const hasExternal = Boolean(staged.external && staged.external.slices?.length);
    if (!hasInternal && !hasExternal) throw new Error("Deployment has no images to program");

    if (hasExternal) {
        const loaderWord = quoteTclWord(staged.external.loaderFile.replace(/\\/g, "/"));
        commands.push("flash bank ep.external stldr 0 0 1 1 [target current]");
        commands.push(`stldr set_loader ep.external ${loaderWord}`);
    }

    commands.push("init");

    const runSteps = [];
    if (connection.expectedUid && target) {
        const expectedUid = String(connection.expectedUid).toUpperCase();
        runSteps.push(targetCheckCommand(target));
        runSteps.push(
            `if {![dict exists $_ep_target_id uid] || [dict get $_ep_target_id uid] eq "" || ` +
                `[string toupper [dict get $_ep_target_id uid]] ne "${expectedUid}"} ` +
                '{ echo "EP_TARGET_MISMATCH uid"; error {Target chip UID does not match trusted loader binding} }'
        );
    }

    runSteps.push("echo EP_FLASH_STAGE=reset_init; reset init");

    runSteps.push(imagePreflight(staged));
    if (hasExternal) {
        const { info } = staged.external;
        runSteps.push(
            "flash probe ep.external; " +
                'set _ep_ext_bank {}; foreach _b [flash list] { if {[dict get $_b name] eq "ep.external"} { set _ep_ext_bank $_b; break } }; ' +
                'if {![llength $_ep_ext_bank] || [dict get $_ep_ext_bank driver] ne "stldr" || ' +
                `[dict get $_ep_ext_bank base] != 0x${info.base.toString(16)} || ` +
                `[dict get $_ep_ext_bank size] != 0x${info.size.toString(16)}} ` +
                "{ error {External Flash bank geometry mismatch} }"
        );
    }

    if (hasInternal) {
        const elfWord = quoteTclWord(staged.internalElf.replace(/\\/g, "/"));
        runSteps.push(buildInternalSectorGuard(staged.internalRanges, staged.protectedBoot));
        runSteps.push(`echo EP_FLASH_STAGE=program; flash write_image erase ${elfWord}`);
        runSteps.push(`echo EP_FLASH_STAGE=verify; verify_image ${elfWord}`);
    }

    if (hasExternal) {
        const { eraseRuns, slices } = staged.external;
        runSteps.push("echo EP_FLASH_STAGE=program");
        for (const run of eraseRuns) {
            runSteps.push(`flash erase_sector ep.external ${run.firstSector} ${run.lastSector}`);
        }
        for (const slice of slices) {
            const sliceWord = quoteTclWord(slice.file.replace(/\\/g, "/"));
            runSteps.push(`flash write_bank ep.external ${sliceWord} 0x${slice.bankOffset.toString(16)}`);
        }
        runSteps.push("echo EP_FLASH_STAGE=verify");
        for (const slice of slices) {
            const sliceWord = quoteTclWord(slice.file.replace(/\\/g, "/"));
            runSteps.push(`flash verify_bank ep.external ${sliceWord} 0x${slice.bankOffset.toString(16)}`);
        }
    }

    runSteps.push(
        "echo EP_DEPLOYMENT_OK; echo {** Verified OK **}; poll off; reset run; echo EP_FLASH_STAGE=reset_run; shutdown"
    );
    commands.push(runSteps.join("; "));
    return commands;
}

// Detect RAM-only ELF or default OpenOCD work-area overlap (e.g. STM32H7 DTCM 0x20000000) to
// provide accurate diagnostics instead of retrying at slower SWD clocks (Issue #57).
function detectRamOrWorkAreaIssue(ranges, target = "") {
    if (!Array.isArray(ranges) || !ranges.length) return null;
    const isRam = ([start, end]) =>
        (start >= 0x20000000 && end <= 0x40000000) || (start >= 0x00000000 && end <= 0x00040000);
    const allRam = ranges.every(isRam);
    // Standard Cortex-M OpenOCD target configs place work-area at 0x20000000 (SRAM/DTCM).
    const overlapsDefaultWorkArea = ranges.some(([start, end]) => start < 0x20010000 && end > 0x20000000);
    if (overlapsDefaultWorkArea && /stm32|gd32|apm32|at32/i.test(String(target || ""))) {
        return { kind: "workAreaOverlap", allRam };
    }
    if (allRam) return { kind: "ramOnly", allRam: true };
    return null;
}

module.exports = {
    buildInternalSectorGuard,
    buildDeploymentOpenOcdCommands,
    detectRamOrWorkAreaIssue
};
