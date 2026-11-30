"use strict";

const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { quoteTclWord } = require("../openocdRunner");
const { runOpenOcdOnce } = require("./openocdExec");
const { invalid, hex } = require("./deploymentImages");

function record(address, type, data) {
    const bytes = Buffer.from([data.length, address >> 8, address & 255, type, ...data]);
    const checksum = -bytes.reduce((sum, byte) => sum + byte, 0) & 255;
    return `:${bytes.toString("hex")}${checksum.toString(16).padStart(2, "0")}`;
}
function combinedHex(images) {
    const records = [];
    let upper = -1;
    for (const span of images.flatMap((image) => image.spans).sort((a, b) => a.address - b.address)) {
        for (let offset = 0; offset < span.size;) {
            const address = span.address + offset;
            if (Math.floor(address / 65536) !== upper) {
                upper = Math.floor(address / 65536);
                records.push(record(0, 4, [upper >> 8, upper & 255]));
            }
            const count = Math.min(255, span.size - offset, 65536 - (address & 65535));
            records.push(record(address & 65535, 0, span.data.subarray(offset, offset + count)));
            offset += count;
        }
    }
    records.push(":00000001ff");
    return `${records.join("\n")}\n`;
}
async function snapshotDeployment(plan) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "emberprobe-deployment-"));
    try {
        const combined = path.join(directory, "deployment.hex");
        await fs.writeFile(combined, combinedHex(plan.images), { flag: "wx", mode: 0o600 });
        const runtime = path.join(directory, "runtime.elf");
        await fs.writeFile(runtime, plan.runtime.bytes, { flag: "wx", mode: 0o600 });
        const files = [];
        for (const image of plan.images) {
            for (const [index, span] of image.spans.entries()) {
                const file = path.join(directory, `${image.id}-${index}.bin`);
                await fs.writeFile(file, span.data, { flag: "wx", mode: 0o600 });
                files.push({ ...span, file, image: image.id, partition: image.partition });
            }
        }
        const configFiles = [];
        for (const [index, config] of plan.configFiles.entries()) {
            const file = path.join(directory, `board-${index}.cfg`);
            await fs.writeFile(file, config.bytes, { flag: "wx", mode: 0o600 });
            configFiles.push({ file, directory: path.dirname(config.file) });
        }
        return {
            directory,
            combined,
            runtime,
            files,
            configFiles,
            dispose: () => fs.rm(directory, { recursive: true, force: true })
        };
    } catch (error) {
        await fs.rm(directory, { recursive: true, force: true });
        throw error;
    }
}

// Inspect every range and sector before the first erase. The sector offsets printed by `flash info ... sectors`
// are relative to the bank. Unknown output is an error rather than permission to erase a guessed range.
function preflightCommand(plan, snapshot) {
    const ranges = snapshot.files
        .map((span) => {
            const partition = plan.partitions.find((item) => item.id === span.partition);
            return `{${hex(span.address)} ${span.size} ${hex(partition.address)} ${hex(partition.address + partition.size)}}`;
        })
        .join(" ");
    return (
        `set _ep_erase {}; set _ep_banks {}; set _ep_index 0; ` +
        `foreach b [flash list] { if {[dict get $b target] eq [target current]} { flash probe $_ep_index }; incr _ep_index }; ` +
        `set _ep_banks [flash list]; foreach r {${ranges}} { lassign $r start size low high; set hits 0; set n 0; ` +
        `foreach b $_ep_banks { set base [dict get $b base]; set end [expr {$base + [dict get $b size]}]; ` +
        `if {[dict get $b target] eq [target current] && $start >= $base && $start + $size <= $end} { ` +
        `incr hits; set info [capture "flash info $n sectors"]; set covered 0; ` +
        String.raw`foreach line [split $info "\n"] { if {[regexp {^\s*#\s*([0-9]+):\s+(0x[0-9a-fA-F]+)\s+\((0x[0-9a-fA-F]+)\s} $line -> sector off len]} { ` +
        `set a [expr {$base + $off}]; set z [expr {$a + $len}]; if {$a < $start + $size && $z > $start} { ` +
        `if {$a < $low || $z > $high} { error DEPLOYMENT_ERASE_PROTECTED }; ` +
        `set first [expr {$a > $start ? $a : $start}]; set last [expr {$z < $start+$size ? $z : $start+$size}]; incr covered [expr {$last-$first}]; ` +
        `dict set _ep_erase "$n,$sector" [list $n $sector] } } }; ` +
        `if {$covered != $size} { error DEPLOYMENT_GEOMETRY_UNKNOWN } }; incr n }; ` +
        `if {$hits != 1} { error DEPLOYMENT_BANK_MISSING } }; echo EP_DEPLOY_STAGE=preflight_ok`
    );
}
function transactionCommand(plan, snapshot, options = {}) {
    const verifyOnly = options.verifyOnly === true;
    const q = (file) => quoteTclWord(file.replace(/\\/g, "/"));
    const writes = verifyOnly
        ? ""
        : `echo EP_DEPLOY_STAGE=erase; dict for {key value} $_ep_erase { lassign $value bank sector; flash erase_sector $bank $sector $sector }; ` +
          `echo EP_DEPLOY_STAGE=write; flash write_image ${q(snapshot.combined)} 0 ihex; `;
    const checks = snapshot.files
        .map((span) => `verify_image ${q(span.file)} ${hex(span.address)} bin; echo EP_DEPLOY_VERIFIED=${span.image}`)
        .join("; ");
    const success = verifyOnly ? `if {$_ep_prior eq "running"} { resume }; ` : options.keepHalted ? "" : "reset run; ";
    return (
        `set _ep_rc [catch { ` +
        `if {[llength [target names]] != 1 || [[target current] cget -type] ni {cortex_m hla_target}} { error DEPLOYMENT_TARGET_UNSUPPORTED }; ` +
        `set _ep_prior [[target current] curstate]; echo EP_DEPLOY_STAGE=preflight; ${verifyOnly ? "halt" : "reset init"}; ` +
        `${preflightCommand(plan, snapshot)}; foreach t [target names] { $t configure -work-area-backup 1 }; ${writes}` +
        `echo EP_DEPLOY_STAGE=verify; set _ep_target [target current]; set _ep_wa [$_ep_target cget -work-area-size]; ` +
        `$_ep_target configure -work-area-size 0; ${checks}; $_ep_target configure -work-area-size $_ep_wa; ` +
        `${success}echo EP_DEPLOY_OK ` +
        `} _ep_error]; if {$_ep_rc} { catch {halt}; echo "EP_DEPLOY_ERROR=$_ep_error" }; ` +
        `if {[catch {set _ep_state [[target current] curstate]}]} { set _ep_state unknown }; ` +
        `echo EP_DEPLOY_STATE=$_ep_state; ` +
        (options.stayConnected
            ? `if {$_ep_rc} { error $_ep_error }`
            : `if {$_ep_rc} { shutdown error } else { shutdown }`)
    );
}
async function runDeployment(plan, connection, options = {}) {
    if (!options.run) {
        const { probeOpenOcdCompatibility } = require("../../skills/_emberprobe/flash-common");
        const compatible = await probeOpenOcdCompatibility(connection.executable);
        if (!compatible.compatible)
            throw invalid("Deployment requires OpenOCD 0.12.0 or newer", "OPENOCD_INCOMPATIBLE");
    }
    const snapshot = options.snapshot || (await snapshotDeployment(plan));
    const result = {
        profile: plan.profile,
        digest: plan.digest,
        scope: plan.scope,
        stage: "init",
        targetState: "unknown",
        writesStarted: false,
        images: plan.images.map((image) => ({ id: image.id, sha256: image.sha256, status: "pending" }))
    };
    let success = false;
    const verified = new Map();
    try {
        const execution = await (options.run || runOpenOcdOnce)({
            ...connection,
            configFiles: snapshot.configFiles,
            buildCommands: () => [
                "foreach t [target names] { $t configure -work-area-backup 1 }",
                "init",
                transactionCommand(plan, snapshot, options)
            ],
            timeoutMs: 120000,
            waitForCloseOnTimeout: true,
            onLine: (line) => {
                let match;
                if ((match = line.match(/^EP_DEPLOY_STAGE=(\w+)$/))) {
                    result.stage = match[1];
                    if (match[1] === "erase") result.writesStarted = true;
                    options.onProgress?.({ stage: match[1], level: "info", message: `Deployment: ${match[1]}` });
                }
                if ((match = line.match(/^EP_DEPLOY_VERIFIED=([\w-]+)$/)))
                    verified.set(match[1], (verified.get(match[1]) || 0) + 1);
                if ((match = line.match(/^EP_DEPLOY_STATE=(\w+)$/))) result.targetState = match[1];
                if (line === "EP_DEPLOY_OK") success = true;
                if ((match = line.match(/^EP_DEPLOY_ERROR=(.*)$/))) result.error = match[1];
            }
        });
        if (
            !success ||
            execution.exitCode !== 0 ||
            plan.images.some((image) => verified.get(image.id) !== image.spans.length)
        ) {
            const code = result.error?.match(/DEPLOYMENT_[A-Z_]+/)?.[0] || "DEPLOYMENT_FAILED";
            throw Object.assign(invalid(result.error || "Deployment did not complete", code), {
                details: { ...result, openocdTail: execution.openocdTail }
            });
        }
        for (const image of result.images) image.status = "verified";
        return { ...result, verified: true };
    } catch (error) {
        if (["OPENOCD_TIMEOUT", "OPENOCD_OUTPUT_LIMIT"].includes(error.code)) result.targetState = "unknown";
        for (const image of result.images) {
            const expected = snapshot.files.filter((file) => file.image === image.id).length;
            image.status =
                verified.get(image.id) === expected
                    ? "verified"
                    : result.writesStarted || result.stage === "verify"
                      ? "unknown"
                      : "pending";
        }
        error.details = { ...result, ...error.details };
        throw error;
    } finally {
        if (!options.snapshot) await snapshot.dispose();
    }
}

module.exports = { combinedHex, snapshotDeployment, preflightCommand, transactionCommand, runDeployment };
