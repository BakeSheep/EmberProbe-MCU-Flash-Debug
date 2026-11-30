"use strict";

// Opt-in Jim Tcl execution against OpenOCD with every hardware command replaced before init.
// No interface/target script is loaded and no physical probe can be opened.
const assert = require("assert");
const { spawnSync } = require("child_process");
const { transactionCommand } = require("../../src/services/deploymentTransaction");
const { buildFlashProgramCommand } = require("../../skills/_emberprobe/openocd-flash");

const executable = process.env.DEPLOYMENT_OPENOCD;
if (!executable) {
    console.log("Set DEPLOYMENT_OPENOCD to run the hardware-free Jim Tcl acceptance test");
    process.exit(0);
}
const mock = String.raw`
set _wa_size 65536; set _bank 0x90000000; set _clock 1000; set _verify_fail 0;
proc init {args} {};
proc reset {args} { echo EP_TEST_RESET };
proc halt {args} {};
proc poll {args} {};
proc target {args} { return cpu };
proc cpu {args} {
    if {[lindex $args 0] eq "curstate"} { return halted };
    if {[lindex $args 0] eq "configure"} {
        if {[lindex $args 1] eq "-work-area-size"} { set ::_wa_size [lindex $args 2] }; return
    };
    switch -- [lindex $args 1] {
        -type { return cortex_m }
        -work-area-size { return $::_wa_size }
        -work-area-phys { return 0x20000000 }
    }
};
proc transport {args} { return swd };
proc adapter {args} {
    if {[llength $args] == 2} { set ::_clock [lindex $args 1] };
    return "$::_clock kHz"
};
proc read_memory {args} { return 0x410fc271 };
proc flash {args} {
    switch [lindex $args 0] {
        list { return [list [list name bank driver mock base $::_bank size 0x1000000 target cpu]] }
        probe { return }
        info { echo "# 0: 0x00000000 (0x1000 4kB) not protected" }
        erase_sector { echo EP_TEST_ERASE }
        write_image { echo EP_TEST_WRITE }
    }
};
proc verify_image {args} {
    if {$::_verify_fail} { error TEST_VERIFY_FAILED };
    echo EP_TEST_VERIFY
};
`;
function run(command, setup = "") {
    const result = spawnSync(executable, ["-c", "noinit", "-c", mock + setup, "-c", command], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000
    });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
}
const plan = { partitions: [{ id: "app", address: 0x90000000, size: 0x1000000 }] };
const snapshot = {
    combined: "fixture.hex",
    files: [
        { file: "first.bin", address: 0x90000000, size: 32, image: "first", partition: "app" },
        { file: "second.bin", address: 0x90000080, size: 32, image: "second", partition: "app" }
    ]
};
const passed = run(transactionCommand(plan, snapshot));
assert.strictEqual(passed.status, 0, passed.output);
assert(passed.output.includes("EP_DEPLOY_OK"), passed.output);
assert.strictEqual((passed.output.match(/^EP_TEST_ERASE$/gm) || []).length, 1, passed.output);
assert(passed.output.indexOf("EP_TEST_ERASE") < passed.output.indexOf("EP_TEST_WRITE"), passed.output);
const protectedPlan = { partitions: [{ id: "app", address: 0x90000010, size: 0x10000 }] };
const protectedResult = run(transactionCommand(protectedPlan, snapshot));
assert.notStrictEqual(protectedResult.status, 0, protectedResult.output);
assert(protectedResult.output.includes("DEPLOYMENT_ERASE_PROTECTED"), protectedResult.output);
assert(!protectedResult.output.includes("EP_TEST_ERASE"), protectedResult.output);
const failed = run(transactionCommand(plan, snapshot), "set _verify_fail 1;");
assert.notStrictEqual(failed.status, 0, failed.output);
assert(!failed.output.includes("EP_DEPLOY_OK"), failed.output);
assert(!failed.output.includes("speed_fallback"), failed.output);
const ram = run(buildFlashProgramCommand('"ram.elf"', 10000, [[0x24000000, 0x24000020]]));
assert.notStrictEqual(ram.status, 0, ram.output);
assert(ram.output.includes("EP_FLASH_BOUNDS_ERROR"), ram.output);
assert(!ram.output.includes("EP_TEST_WRITE"), ram.output);
const flash = run(buildFlashProgramCommand('"app.elf"', 10000, [[0x90000000, 0x90000020]]));
assert.strictEqual(flash.status, 0, flash.output);
assert(flash.output.includes("EP_TEST_VERIFY"), flash.output);
const overlap = run(
    buildFlashProgramCommand('"overlap.elf"', 10000, [[0x20000000, 0x20000020]]),
    "set _bank 0x20000000;"
);
assert.strictEqual(overlap.status, 0, overlap.output);
assert(overlap.output.includes("EP_FLASH_WORK_AREA_HOST_VERIFY"), overlap.output);
console.log("Real OpenOCD Jim Tcl deployment ordering, sector protection and RAM rejection passed");
