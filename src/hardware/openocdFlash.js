"use strict";
const { boardArch, flashAlternatives } = require("./boardFlash");
const { normalizeAdapterSpeed, probeFamily } = require("./probeConnection");
const { isTcpBackend, isCmsisDapHid, HIGH_RTT_CPUID_US, ADAPTER_SPEED_ERROR } = require("./probeSpeedPolicy");
const { isBundledOpenOcd, isVerifiedBridgedTcp } = require("./openocdLaunch");

// Double-quoted Tcl strings still expand $variables and [commands], so paths are escaped character by character.
function quoteTclWord(value) {
    const escaped = String(value)
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\$/g, "\\$")
        .replace(/\[/g, "\\[")
        .replace(/\]/g, "\\]")
        .replace(/\r/g, "\\r")
        .replace(/\n/g, "\\n");
    return `"${escaped}"`;
}

// Clock requested while programming when the user leaves adapterSpeedKhz at 0. Drivers clamp it to the
// probe's own ceiling (ST-Link V2 4 MHz, V3 24 MHz; J-Link reports its model maximum; CMSIS-DAP firmware
// uses its fastest divider), so these are upper requests rather than promises.
const FLASH_SPEED_KHZ = Object.freeze({ stlink: 24000, jlink: 15000, "cmsis-dap": 10000 });
const CMSIS_DAP_HID_FLASH_SPEED_KHZ = 4000;

function flashSpeedKhz(connection = {}, launch = null) {
    const explicit = normalizeAdapterSpeed(connection.adapterSpeedKhz);
    if (explicit) return explicit;
    const requestedBoost =
        isVerifiedBridgedTcp(connection, launch) && connection.allowFlashSpeedBoost === true
            ? normalizeAdapterSpeed(connection.flashSpeedKhz)
            : 0;
    if (requestedBoost) return requestedBoost;
    if (isTcpBackend(connection)) return 0;
    return (isCmsisDapHid(connection) ? CMSIS_DAP_HID_FLASH_SPEED_KHZ : FLASH_SPEED_KHZ[probeFamily(connection)]) || 0;
}

function flashTimeoutMs(connection = {}, defaultMs = 120000) {
    return isTcpBackend(connection) ? defaultMs * 2 : defaultMs;
}

function flashBridgeTimeoutMs(connection = {}, defaultOpenOcdMs = 120000, overheadMs = 30000) {
    return flashTimeoutMs(connection, defaultOpenOcdMs) + overheadMs;
}

const FLASH_STAGE =
    /^\s*EP_FLASH_STAGE=(init|reset_init|reset_halt|reset_run|program|program_boost|verify|verify_boost|speed_fallback)\s*$/;
const FLASH_EXIT_TRAILER =
    /^\s*(?:shutdown command invoked|embedded:startup\.tcl:\d+:\s*Error:\s*$|Traceback \(most recent call last\):|in procedure ['"][^'"]+['"]|shutdown error)\s*$/i;
const FLASH_PROGRAM_SUMMARY_FAILURE = /^\s*\*\*\s*(?:Programming|Verify)\s+Failed\s*\*\*\s*$/i;
const FLASH_ERROR_HINT =
    /\bError\s*:|\berror\b|failed|unable|could not|cannot|denied|timed? ?out|\blibusb_|\bhid_(?:write|read)|^EP_FLASH_BOUNDS_ERROR\b/i;

// When a boosted flash falls back to the script clock and the slow retry also fails, diagnose from the
// post-fallback output so tentative boost-phase errors do not shadow the real failure cause.
function effectiveFlashDiagnosticLines(lines) {
    const list = Array.isArray(lines) ? lines : [];
    let fallbackIndex = -1;
    for (let i = list.length - 1; i >= 0; i--) {
        if (/^\s*EP_FLASH_STAGE=speed_fallback\s*$/.test(String(list[i] || ""))) {
            fallbackIndex = i;
            break;
        }
    }
    if (fallbackIndex >= 0) {
        const after = list.slice(fallbackIndex + 1).filter((line) => String(line || "").trim());
        if (after.length) {
            const hasVerifyStage = after.some((line) => /^\s*EP_FLASH_STAGE=verify\s*$/.test(String(line)));
            const trailerIndex = after.findIndex((line) => FLASH_EXIT_TRAILER.test(String(line)));
            let selected = trailerIndex > 0 ? after.slice(0, trailerIndex) : after;
            if (!selected.some((line) => !FLASH_STAGE.test(String(line)))) selected = after;
            if (!hasVerifyStage) {
                const summaryIndex = selected.findIndex((line) => FLASH_PROGRAM_SUMMARY_FAILURE.test(String(line)));
                if (summaryIndex > 0) {
                    const beforeSummary = selected.slice(0, summaryIndex);
                    if (
                        beforeSummary.some(
                            (line) =>
                                !/^\s*(?:Info|Debug)\s*:/i.test(String(line)) && FLASH_ERROR_HINT.test(String(line))
                        )
                    ) {
                        selected = beforeSummary;
                    }
                }
            }
            return [list[fallbackIndex], ...selected];
        }
    }
    return list;
}

// Raise the SWD clock after reset-init has set up the target clocks. Only Cortex-M over SWD: its DP is
// asynchronous to the core clock. Skip automatic boosting on high-RTT links (e.g. wireless USB dongles)
// unless an explicit adapter speed was configured, verify three consecutive CPUID reads at the raised
// clock, and re-examine after restoring on failure.
// The saved clock and CPUID are shared by the retry and GDB restore paths.
const BOOST_PROC =
    "proc _ep_flash_set_speed {khz} { " +
    "set result [capture [list adapter speed $khz]]; " +
    `if {[regexp -nocase {${ADAPTER_SPEED_ERROR}|(^|[^[:alnum:]_])hid_(write|read_timeout)([^[:alnum:]_]|$)} $result]} { error {${ADAPTER_SPEED_ERROR}} } }; ` +
    "proc _ep_flash_restore {base expected} { " +
    "_ep_flash_set_speed $base; " +
    "if {![regexp {(\\d+)\\s*kHz} [adapter speed] -> restored] || $restored != $base} { " +
    "error {Could not restore the base SWD clock} }; " +
    "catch { [target current] arp_examine }; " +
    "if {[read_memory 0xE000ED00 32 1] ne $expected} { error {Could not verify CPUID at the base SWD clock} } }; " +
    "proc _ep_flash_abort_boost {base expected} { " +
    "if {[catch {_ep_flash_restore $base $expected} _ep_err]} { " +
    'echo EP_FLASH_STAGE=speed_fallback; echo "Error: $_ep_err"; error $_ep_err }; ' +
    "echo EP_FLASH_STAGE=program; return 0 }; " +
    "proc _ep_flash_boost {khz cpuidVar {allowHighRtt 0}} { " +
    "if {$khz <= 0 || ![llength [info commands capture]] || [catch { set t [target current]; " +
    "expr {[$t cget -type] in {cortex_m hla_target} && [transport select] in {swd hla_swd dapdirect_swd}} } ok] || !$ok} { return 0 }; " +
    "if {[catch {adapter speed} speed] || ![regexp {(\\d+)\\s*kHz} $speed -> base] || $base >= $khz} { return 0 }; " +
    "if {[llength [info commands time]]} { " +
    "set _ep_times {}; " +
    "for {set _ep_i 0} {$_ep_i < 3} {incr _ep_i} { " +
    "if {[catch {set _ep_us [lindex [time {set _ep_cur [read_memory 0xE000ED00 32 1]}] 0]}]} { return 0 }; " +
    "if {$_ep_i == 0} { set expected $_ep_cur } elseif {$_ep_cur ne $expected} { return 0 }; " +
    "lappend _ep_times $_ep_us }; " +
    "set _ep_us [lindex [lsort -real $_ep_times] 1]; " +
    `if {!$allowHighRtt && $_ep_us >= ${HIGH_RTT_CPUID_US}} { return 0 } ` +
    "} else { if {[catch {read_memory 0xE000ED00 32 1} expected]} { return 0 } }; " +
    "echo EP_FLASH_STAGE=program_boost; " +
    "if {[catch {_ep_flash_set_speed $khz}]} { return [_ep_flash_abort_boost $base $expected] }; " +
    "for {set _ep_i 0} {$_ep_i < 3} {incr _ep_i} { " +
    "if {[catch {read_memory 0xE000ED00 32 1} actual] || $actual ne $expected} { " +
    "return [_ep_flash_abort_boost $base $expected] } }; " +
    "if {[catch {adapter speed} speed] || ![regexp {(\\d+)\\s*kHz} $speed -> now] || $now < $base} { " +
    "return [_ep_flash_abort_boost $base $expected] }; " +
    "if {$now == $base} { echo EP_FLASH_STAGE=program; return 0 }; " +
    "upvar #0 $cpuidVar savedCpuid; set savedCpuid $expected; echo EP_FLASH_SPEED=$now; return $base }; ";

// Restore the clock that reset-init chose, re-examine, and repeat reset-init before the single slow retry.
const SLOW_PROC =
    "proc _ep_flash_slow {} { echo EP_FLASH_STAGE=speed_fallback; " +
    "if {[catch {_ep_flash_restore $::_ep_flash_base $::_ep_flash_cpuid} _ep_err]} { " +
    'echo "Error: $_ep_err"; error $_ep_err }; ' +
    "set ::_ep_flash_base 0; set ::_ep_flash_khz 0; reset init }; ";

function assertFlashTarget(executable, target) {
    const alternatives = flashAlternatives(target);
    if (!alternatives.length || !executable || !isBundledOpenOcd(executable)) return;
    throw Object.assign(
        new Error(
            `${target} has no default Flash bank. Select a matching board or part in MCU settings (${alternatives.join(", ")}).`
        ),
        { code: "OPENOCD_FLASH_TARGET_REQUIRED", details: { target, alternatives } }
    );
}

function requiresFlashBounds(target) {
    if (boardArch(target)) return true;
    return /^(?:artery\/at32f4(?:x(?:-1024)?|3x-1024)|gigadevice\/gd32f[13](?:x0|0x)(?:-\d+)?|geehy\/apm32(?:e103(?:-512)?|e030)|wch\/ch32f103(?:-32)?)\.cfg$/i.test(
        target
    );
}

function buildFlashBoundsCommand(ranges) {
    const merged = [];
    for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
        if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            end <= start ||
            end > 0x100000000
        )
            throw new Error("Invalid Flash image address interval");
        const last = merged.at(-1);
        if (last && last[1] >= start) last[1] = Math.max(last[1], end);
        else merged.push([start, end]);
    }
    // Keep the command within both Windows argv and the GDB monitor packet budget.
    if (!merged.length || merged.length > 128) throw new Error("Expected 1 to 128 nonoverlapping Flash image ranges");
    const intervals = merged.map(([start, end]) => `{${start} ${end}}`).join(" ");
    return (
        "proc _ep_flash_check {ranges} { " +
        "set target [target current]; set banks {}; foreach bank [flash list] { " +
        "if {[dict get $bank target] eq $target} { flash probe [dict get $bank name] } }; " +
        "foreach bank [flash list] { if {[dict get $bank target] eq $target} { " +
        "set base [dict get $bank base]; set size [dict get $bank size]; " +
        "if {$size > 0} { lappend banks [list $base [expr {$base + $size}]] } } }; " +
        'if {![llength $banks]} { set msg "No Flash banks could be verified for the current target"; echo "EP_FLASH_BOUNDS_ERROR $msg"; error $msg }; ' +
        "set banks [lsort -integer -index 0 $banks]; foreach range $ranges { " +
        "lassign $range next end; foreach bank $banks { lassign $bank low high; " +
        "if {$next >= $low && $next < $high} { set next $high }; if {$next >= $end} { break } }; " +
        'if {$next < $end} { set msg [format "Image address 0x%08x is outside the configured Flash banks" $next]; echo "EP_FLASH_BOUNDS_ERROR $msg"; error $msg } } }; ' +
        `_ep_flash_check {${intervals}}; ` +
        "echo EP_FLASH_BOUNDS_OK"
    );
}

// The file word is already quoted by quoteTclWord. OpenOCD owns reset, writes, verification and
// target events. Validate Flash bounds before the first write and optionally raise the clock.
function buildFlashProgramCommand(
    fileWord,
    speedKhz = 0,
    ranges = undefined,
    { explicitSpeed = false, allowHighRtt = false } = {}
) {
    const khz = normalizeAdapterSpeed(speedKhz);
    const bounds = ranges ? `${buildFlashBoundsCommand(ranges)}; ` : "";
    const boostArgs =
        explicitSpeed || allowHighRtt ? "$::_ep_flash_khz ::_ep_flash_cpuid 1" : "$::_ep_flash_khz ::_ep_flash_cpuid";
    return (
        BOOST_PROC +
        SLOW_PROC +
        `proc _ep_flash_program {file} { set ::_ep_flash_khz ${khz}; set ::_ep_flash_base 0; ` +
        "local proc reset {args} { echo EP_FLASH_STAGE=reset_[lindex $args 0]; upcall reset {*}$args }; " +
        "local proc flash {args} { " +
        'if {[llength $args] != 3 || [lindex $args 0] ne "write_image" || [lindex $args 1] ne "erase"} { ' +
        "return [upcall flash {*}$args] }; " +
        bounds +
        `set ::_ep_flash_base [_ep_flash_boost ${boostArgs}]; ` +
        "if {!$::_ep_flash_base} { echo EP_FLASH_STAGE=program; return [upcall flash {*}$args] }; " +
        "echo EP_FLASH_STAGE=program_boost; if {![catch {upcall flash {*}$args}]} { return }; " +
        "_ep_flash_slow; echo EP_FLASH_STAGE=program; upcall flash {*}$args }; " +
        "local proc verify_image {args} { if {!$::_ep_flash_base} { return [upcall verify_image {*}$args] }; " +
        "echo EP_FLASH_STAGE=verify_boost; if {![catch {upcall verify_image {*}$args}]} { return }; " +
        "_ep_flash_slow; echo EP_FLASH_STAGE=program; upcall flash write_image erase {*}$args; " +
        "echo EP_FLASH_STAGE=verify; upcall verify_image {*}$args }; " +
        "echo EP_FLASH_STAGE=init; program $file verify reset exit }; " +
        `_ep_flash_program ${fileWord}`
    );
}

// The same raise for a GDB download over `monitor`: the previous clock stays in a Tcl global for
// DOWNLOAD_CLOCK_RESTORE and is printed, with BOOST_PROC's EP_FLASH_SPEED, for the adapter to read.
function buildDownloadBoostCommand(speedKhz, { explicitSpeed = false, allowHighRtt = false } = {}) {
    const khz = normalizeAdapterSpeed(speedKhz);
    const boostArgs = explicitSpeed || allowHighRtt ? `${khz} ::_ep_download_cpuid 1` : `${khz} ::_ep_download_cpuid`;
    return (
        BOOST_PROC +
        `set ::_ep_download_base [_ep_flash_boost ${boostArgs}]; ` +
        "if {$::_ep_download_base} { echo EP_FLASH_STAGE=program_boost }; " +
        "echo EP_DOWNLOAD_BASE=$::_ep_download_base"
    );
}

const DOWNLOAD_CLOCK_RESTORE =
    "if {![info exists ::_ep_download_base] || !$::_ep_download_base} { error {No saved download clock} }; " +
    "_ep_flash_restore $::_ep_download_base $::_ep_download_cpuid; " +
    "set ::_ep_download_base 0; echo EP_FLASH_STAGE=program; echo EP_DOWNLOAD_RESTORED";

// J-Link logs its clamp before the marker; other drivers already report the effective clock in the marker.
function flashClockTracker() {
    let reduced = null;
    return (line) => {
        const clamp = String(line).match(/Reduced speed from (\d+) kHz to (\d+) kHz/i);
        if (clamp) reduced = { from: Number(clamp[1]), to: Number(clamp[2]) };
        const marker = String(line).match(/^\s*EP_FLASH_SPEED=(\d+)\s*$/);
        if (!marker) return 0;
        const khz = Number(marker[1]);
        return reduced?.from === khz ? reduced.to : khz;
    };
}

function flashPhaseFromLine(line, previous = "openocd_start") {
    const marker = String(line).match(FLASH_STAGE);
    if (marker) return marker[1];
    if (/programming started/i.test(line)) return "program";
    if (/verify started/i.test(line)) return "verify";
    if (/resetting target/i.test(line)) return "reset_run";
    return previous;
}

// Errors logged while trying the raised clock are expected and handled in Tcl.
function isTentativeFlashPhase(phase) {
    return phase === "program_boost" || phase === "verify_boost";
}

module.exports = {
    quoteTclWord,
    FLASH_SPEED_KHZ,
    CMSIS_DAP_HID_FLASH_SPEED_KHZ,
    flashSpeedKhz,
    flashTimeoutMs,
    flashBridgeTimeoutMs,
    effectiveFlashDiagnosticLines,
    buildFlashProgramCommand,
    assertFlashTarget,
    requiresFlashBounds,
    buildFlashBoundsCommand,
    buildDownloadBoostCommand,
    DOWNLOAD_CLOCK_RESTORE,
    flashClockTracker,
    flashPhaseFromLine,
    isTentativeFlashPhase
};
