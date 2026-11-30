"use strict";

const { Event } = require("@vscode/debugadapter");
const { quote } = require("../debug/mi");
const { SYSTEM_CLOCK } = require("../samplingClock");
const { readImage, bytesAt, invalid, hex } = require("./deploymentImages");
const { transactionCommand } = require("./deploymentTransaction");
const { contained } = require("./deploymentPlan");

class DebugStartup {
    constructor(session, clock = SYSTEM_CLOCK) {
        this.session = session;
        this.clock = clock;
        this.evidence = null;
        this.image = null;
        this.pending = false;
        this.generation = 0;
    }
    get options() {
        return this.session.config.__emberprobeDeployment;
    }
    console(command) {
        return this.session.mi.command(`-interpreter-exec console ${quote(command)}`, 120000);
    }
    publish(value) {
        this.evidence = value;
        this.session.sendEvent(new Event("emberprobe.firmwareConsistency", value));
        return value;
    }
    invalidate() {
        this.generation++;
        if (this.options)
            this.publish({ status: "unknown", scope: "runtime", elfSha256: this.options.plan.runtime.sha256 });
    }
    async initialize() {
        const options = this.options;
        if (!options) return;
        if (this.session.config.serverGroup || this.session.config.servertype === "external")
            throw invalid("Deployment startup requires a single-core managed OpenOCD session");
        if (!["reset", "bootloader", "ram"].includes(options.mode)) throw invalid("Invalid deployment startup mode");
        this.image = await readImage(options.snapshot.runtime, { format: "elf" });
        if (this.image.sha256 !== options.plan.runtime.sha256)
            throw invalid("Runtime snapshot changed", "DEPLOYMENT_CHANGED");
        this.vector = bytesAt(this.image.sections, options.plan.runtime.vectorTable, 8);
        this.sp = this.vector.readUInt32LE(0);
        this.pc = this.vector.readUInt32LE(4) - 1;
        if (
            !(this.vector.readUInt32LE(4) & 1) ||
            this.sp % 8 ||
            options.plan.runtime.vectorTable % 128 ||
            !options.plan.partitions.some(
                (partition) =>
                    partition.kind === "ram" &&
                    this.sp > partition.address &&
                    this.sp <= partition.address + partition.size
            ) ||
            !this.image.sections.some(
                (section) => section.executable && !section.writable && contained(section, this.pc, 2)
            )
        )
            throw invalid("Invalid Cortex-M application vector table");
        this.invalidate();
    }
    async read(address, count) {
        const result = await this.session.mi.command(`-data-read-memory-bytes ${hex(address)} ${count}`);
        const parts = [];
        let cursor = address;
        for (const block of result.memory || []) {
            if (BigInt(block.begin) !== BigInt(cursor) || !/^(?:[\da-f]{2})+$/i.test(block.contents))
                throw invalid("Target returned incomplete runtime bytes", "DEPLOYMENT_VERIFY_UNKNOWN");
            const bytes = Buffer.from(block.contents, "hex");
            cursor += bytes.length;
            parts.push(bytes);
        }
        if (cursor !== address + count)
            throw invalid("Target returned incomplete runtime bytes", "DEPLOYMENT_VERIFY_UNKNOWN");
        return Buffer.concat(parts);
    }
    async compare(sections, load = false) {
        const epoch = this.session.executionEpoch;
        const generation = this.generation;
        const deadline = this.clock.now() + 120000;
        let checkedBytes = 0;
        // GDB can otherwise substitute local .text bytes or an earlier target cache for live evidence.
        await this.session.mi.command("-gdb-set trust-readonly-sections off");
        await this.console("maintenance flush dcache");
        for (const section of sections) {
            for (let offset = 0; offset < section.size; offset += 4096) {
                if (this.clock.now() >= deadline)
                    throw invalid("Runtime verification budget expired", "DEPLOYMENT_VERIFY_UNKNOWN");
                const expected = section.data.subarray(offset, offset + 4096);
                const actual = await this.read(
                    (load ? section.loadAddress : section.address) + offset,
                    expected.length
                );
                if (generation !== this.generation || epoch !== this.session.executionEpoch || this.session.running)
                    throw invalid("Execution changed during verification", "DEPLOYMENT_VERIFY_UNKNOWN");
                if (!actual.equals(expected))
                    throw invalid(`Target differs from runtime section ${section.name}`, "DEPLOYMENT_RUNTIME_MISMATCH");
                checkedBytes += expected.length;
            }
        }
        return checkedBytes;
    }
    async verify() {
        if (!this.options || !this.image || this.session.running) return this.evidence;
        const epoch = this.session.executionEpoch;
        const generation = this.generation;
        try {
            const checkedBytes = await this.compare(this.image.sections.filter((section) => !section.writable));
            if (generation !== this.generation || epoch !== this.session.executionEpoch || this.session.running)
                throw invalid("Execution changed during verification", "DEPLOYMENT_VERIFY_UNKNOWN");
            return this.publish({
                status: "match",
                scope: "runtime",
                elfSha256: this.image.sha256,
                checkedBytes,
                epoch,
                checkedAt: this.clock.now()
            });
        } catch (error) {
            if (generation === this.generation && epoch === this.session.executionEpoch)
                this.publish({
                    status: error.code === "DEPLOYMENT_RUNTIME_MISMATCH" ? "mismatch" : "unknown",
                    scope: "runtime",
                    elfSha256: this.image.sha256,
                    epoch,
                    reason: error.message
                });
            throw error;
        }
    }
    async loadRam() {
        const { partitions } = this.options.plan;
        for (const section of this.image.sections) {
            if (
                !partitions.some(
                    (partition) => partition.kind === "ram" && contained(partition, section.loadAddress, section.size)
                )
            )
                throw invalid("Direct RAM debugging cannot write a Flash section");
        }
        const registers = (await this.session.mi.command("-data-list-register-names"))["register-names"] || [];
        if (
            !["msp", "sp", "pc", "xpsr", "control"].every((name) => registers.includes(name)) ||
            registers.includes("cpsr")
        )
            throw invalid("Direct RAM startup requires confirmed Cortex-M register support");
        await this.console("monitor reset init");
        await this.console("monitor [target current] configure -work-area-size 0");
        // Cortex-M0 lacks VTOR, and M0+ makes it optional. Do not guess register availability there.
        const cpuid = ((await this.read(0xe000ed00, 4)).readUInt32LE() >>> 4) & 0xfff;
        if (![0xc23, 0xc24, 0xc27].includes(cpuid))
            throw invalid("Direct RAM startup cannot confirm VTOR support on this core");
        const deadline = this.clock.now() + 120000;
        for (const section of this.image.sections) {
            for (let offset = 0; offset < section.size; offset += 4096) {
                if (this.clock.now() >= deadline) throw invalid("RAM load budget expired", "DEPLOYMENT_VERIFY_UNKNOWN");
                const data = section.data.subarray(offset, offset + 4096).toString("hex");
                await this.session.mi.command(`-data-write-memory-bytes ${hex(section.loadAddress + offset)} ${data}`);
            }
        }
        await this.compare(this.image.sections, true);
        const vtor = Buffer.alloc(4);
        vtor.writeUInt32LE(this.options.plan.runtime.vectorTable);
        await this.session.mi.command(`-data-write-memory-bytes 0xe000ed08 ${vtor.toString("hex")}`);
        for (const [name, value] of [
            ["control", 0],
            ["msp", this.sp],
            ["sp", this.sp],
            ["xpsr", 0x01000000],
            ["pc", this.pc],
            ...["primask", "basepri", "faultmask"].filter((name) => registers.includes(name)).map((name) => [name, 0])
        ])
            await this.console(`set $${name} = ${hex(value)}`);
    }
    async handoff() {
        const session = this.session;
        const result = await session.mi.command(`-break-insert -h -t *${hex(this.pc)}`);
        const breakpoint = result.bkpt;
        if (!breakpoint?.number || !/hw|hardware/i.test(breakpoint.type || "")) {
            if (breakpoint?.number) await session.mi.command(`-break-delete ${breakpoint.number}`);
            throw invalid("Application handoff requires an available hardware breakpoint");
        }
        await this.console("monitor reset halt");
        let waiter, timer;
        const stopped = new Promise((resolve, reject) => {
            waiter = { resolve, reject };
            session.stopWaiters.add(waiter);
            timer = this.clock.schedule(
                () => reject(invalid("Bootloader did not reach the application", "DEPLOYMENT_BOOT_TIMEOUT")),
                this.options.plan.startup.timeoutMs
            );
        });
        try {
            const [record] = await Promise.all([stopped, session.execute("-exec-continue")]);
            if (record.data.reason !== "breakpoint-hit" || String(record.data.bkptno) !== String(breakpoint.number))
                throw invalid("Target stopped before the application handoff", "DEPLOYMENT_BOOT_INTERRUPTED");
        } catch (error) {
            await session.interrupt().catch(() => {});
            throw error;
        } finally {
            this.clock.cancel(timer);
            session.stopWaiters.delete(waiter);
            await session.mi.command(`-break-delete ${breakpoint.number}`).catch(() => {});
        }
    }
    async start(restart = false) {
        if (!this.image) await this.initialize();
        this.pending = true;
        this.invalidate();
        let disabled = [];
        let stage = "prepare";
        let images = [];
        try {
            if (this.session.config.attach) {
                await this.console("monitor halt");
                await this.verify();
                return;
            }
            // A bootloader can overwrite software traps while copying RAM. Remove enabled traps before
            // reset and restore them only after the newly loaded application has been verified.
            const table = await this.session.mi.command("-break-list");
            disabled = (table.BreakpointTable?.body || [])
                .map((entry) => entry.bkpt || entry)
                .filter((entry) => entry.enabled === "y" && entry.type === "breakpoint")
                .map((entry) => String(entry.number));
            if (disabled.some((id) => !/^\d+(?:\.\d+)?$/.test(id)))
                throw invalid("Invalid software breakpoint identity");
            if (disabled.length) await this.session.mi.command(`-break-disable ${disabled.join(" ")}`);
            if (this.options.mode === "ram") await this.loadRam();
            else {
                if (!restart) {
                    stage = "storage";
                    images = this.options.plan.images.map(({ id, sha256 }) => ({ id, sha256, status: "unknown" }));
                    await this.console(
                        `monitor ${transactionCommand(this.options.plan, this.options.snapshot, { stayConnected: true, keepHalted: true })}`
                    );
                    for (const image of images) image.status = "verified";
                }
                stage = "handoff";
                await this.handoff();
            }
            stage = "runtime";
            await this.verify();
            if (disabled.length) await this.session.mi.command(`-break-enable ${disabled.join(" ")}`);
        } catch (error) {
            await this.session.interrupt().catch(() => {});
            await this.console("monitor [target current] configure -event gdb-detach {halt}").catch(() => {});
            let targetState = "unknown";
            try {
                await this.console("monitor halt");
                targetState = "halted";
            } catch {
                /* Communication failure leaves state unknown. */
            }
            error.details = {
                ...error.details,
                profile: this.options.plan.profile,
                scope: this.options.plan.scope,
                stage,
                images,
                targetState
            };
            throw error;
        } finally {
            this.pending = false;
        }
    }
}

module.exports = { DebugStartup };
