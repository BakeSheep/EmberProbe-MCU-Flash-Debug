"use strict";

const {
    CPUID_ADDR,
    ROM_PIDR0_ADDR,
    ROM_PIDR4_ADDR,
    ROM_CIDR_ADDR,
    idcodeBaseForTarget,
    uidBaseForTarget,
    flashSizeBaseForTarget,
    decodeCpuid
} = require("./chip/rules");
const { createChipParser } = require("./chip/parser");
const { FAULT_REGS } = require("./faultInfo");

const DHCSR = 0xe000edf0;
const DCRSR = 0xe000edf4;
const DCRDR = 0xe000edf8;
const DEMCR = 0xe000edfc;
const AIRCR = 0xe000ed0c;
const VTOR = 0xe000ed08;
const S_REGRDY = 1 << 16;
const S_HALT = 1 << 17;
const S_RESET_ST = 1 << 25;
const DEBUG_KEY = 0xa05f0000;
const C_DEBUGEN = 1;
const C_HALT = 1 << 1;
const VC_CORERESET = 1;
const SYSRESETREQ = 1 << 2;
const VECTKEY = 0x05fa0000;
const AIRCR_PRIGROUP = 0x700;
const REGISTER_SELECTORS = { sp: 13, lr: 14, pc: 15, xpsr: 16, special: 20 };
const RESET_TRANSPORT_ERRORS = new Set(["XRDAP_WRITE_FAILED", "XRDAP_STATUS", "XRDAP_IO", "XRDAP_TIMEOUT"]);

const hex = (word) => "0x" + (word >>> 0).toString(16).toUpperCase().padStart(8, "0");
const readWord = async (memory, address) => (await memory.read(address, 4)).readUInt32LE(0);
const stateOf = (dhcsr) => ((dhcsr & S_HALT) !== 0 ? "halted" : "running");
const now = (memory) => memory.clock.monotonicMs?.() ?? memory.clock.now();
const delay = (memory, ms) => new Promise((resolve) => memory.clock.schedule(resolve, ms));
const failure = (code, message) => Object.assign(new Error(message), { code, retryable: false });

async function optionalWord(memory, address) {
    try {
        return await readWord(memory, address);
    } catch (error) {
        if (error.code !== "XRDAP_ITEM") throw error;
        return null;
    }
}

async function waitForStatus(memory, predicate, timeoutMs, reset = false) {
    const deadline = now(memory) + timeoutMs;
    while (now(memory) <= deadline) {
        try {
            const word = await optionalWord(memory, DHCSR);
            if (word !== null && predicate(word)) return word;
        } catch (error) {
            if (!reset || !RESET_TRANSPORT_ERRORS.has(error.code)) throw error;
        }
        await delay(memory, 2);
    }
    throw failure("CHIP_CONTROL_FAILED", "The Cortex-M did not acknowledge the requested state");
}

async function changeHaltState(memory, halt) {
    await memory.writeWord(DHCSR, DEBUG_KEY | C_DEBUGEN | (halt ? C_HALT : 0));
    return waitForStatus(memory, (word) => !!(word & S_HALT) === halt, 100);
}

async function readCoreRegister(memory, name) {
    if (stateOf(await readWord(memory, DHCSR)) !== "halted")
        throw failure("DEBUG_STATE_CHANGED", "The Cortex-M is no longer halted");
    await memory.writeWord(DCRSR, REGISTER_SELECTORS[name]);
    await waitForStatus(memory, (word) => (word & (S_REGRDY | S_HALT)) === (S_REGRDY | S_HALT), 100);
    const value = await readWord(memory, DCRDR);
    if (stateOf(await readWord(memory, DHCSR)) !== "halted")
        throw failure("DEBUG_STATE_CHANGED", "The Cortex-M resumed while its registers were read");
    return value;
}

async function assertCortexM(memory) {
    const chip = decodeCpuid(await readWord(memory, CPUID_ADDR));
    if (!chip?.core?.startsWith("Cortex-M"))
        throw failure("XRDAP_UNSUPPORTED_TARGET", "The target CPUID does not identify a supported Cortex-M");
}

async function resetRun(memory) {
    const demcr = await readWord(memory, DEMCR);
    const aircr = await readWord(memory, AIRCR);
    const restore = (demcr & VC_CORERESET) !== 0;
    try {
        if (restore) await memory.writeWord(DEMCR, demcr & ~VC_CORERESET);
        await readWord(memory, DHCSR); // Clear any previous reset indication.
        try {
            await memory.writeWord(AIRCR, VECTKEY | (aircr & AIRCR_PRIGROUP) | SYSRESETREQ);
        } catch (error) {
            // The reset can interrupt its own acknowledgment. Poll for the transition without resending it.
            if (!RESET_TRANSPORT_ERRORS.has(error.code)) throw error;
        }
        return await waitForStatus(memory, (word) => (word & S_RESET_ST) !== 0, 500, true);
    } finally {
        if (restore) await memory.forCleanup().writeWord(DEMCR, demcr);
    }
}

async function controlCortexM(memory, action) {
    await assertCortexM(memory);
    if (action === "reset") return { state: stateOf(await resetRun(memory)) };
    if (action !== "pause" && action !== "continue") throw failure("CHIP_ACTION_INVALID", "Unknown Cortex-M action");
    const halt = action === "pause";
    const expected = halt ? "running" : "halted";
    if (stateOf(await readWord(memory, DHCSR)) !== expected)
        throw failure("CHIP_CONTROL_FAILED", `Target is no longer ${expected}`);
    return { state: stateOf(await changeHaltState(memory, halt)) };
}

async function readChipInfoXrDap(memory, { target, clockHz, canWrite }) {
    const parser = createChipParser(target);
    const reads = [
        [CPUID_ADDR, 1],
        [idcodeBaseForTarget(target), 1],
        [uidBaseForTarget(target), 3],
        [flashSizeBaseForTarget(target), 1],
        [ROM_PIDR4_ADDR, 4],
        [ROM_PIDR0_ADDR, 4],
        [ROM_CIDR_ADDR, 4]
    ];
    for (const [address, count] of reads) {
        if (!address) continue;
        try {
            const bytes = await memory.read(address, count * 4);
            parser.acceptMemory(
                address,
                Array.from({ length: count }, (_, index) => bytes.readUInt32LE(index * 4))
            );
        } catch (error) {
            if (error.code !== "XRDAP_ITEM") throw error;
        }
    }
    const status = await optionalWord(memory, DHCSR);
    const targetState = status === null ? "unknown" : stateOf(status);
    const info = {
        probeName: "XR-DAP",
        targetName: target,
        transport: "SWD",
        endian: "little",
        clock: `${Math.round(clockHz / 1000)} kHz`,
        targetState
    };
    if (targetState === "halted" && canWrite) {
        for (const name of ["pc", "sp", "lr"]) info[name] = hex(await readCoreRegister(memory, name));
    }
    return parser.finish(0, info);
}

async function exceptionHandler(memory, xpsr) {
    const number = xpsr & 0x1ff;
    if (number < 2) return "";
    const vtor = await optionalWord(memory, VTOR);
    if (vtor === null) return "";
    const address = ((vtor & 0xffffff80) >>> 0) + number * 4;
    if (address >= 0x40000000 && (address < 0x60000000 || address >= 0xa0000000)) return "";
    const handler = await optionalWord(memory, address);
    return handler === null ? "" : hex(handler);
}

async function readFaultInfoXrDap(memory, canWrite) {
    const values = {};
    const registers = {};
    await assertCortexM(memory);
    const targetState = stateOf(await readWord(memory, DHCSR));
    for (const [name, address] of Object.entries(FAULT_REGS)) {
        const value = await optionalWord(memory, address);
        if (value !== null) {
            values[name] = value;
            registers[name] = hex(value);
        }
    }
    if (values.cfsr === undefined && values.hfsr === undefined)
        throw failure("FAULT_READ_FAILED", "The XR-DAP target did not return its fault registers");
    const result = {
        targetState,
        registers,
        values,
        pc: "",
        sp: "",
        lr: "",
        xpsr: "",
        primask: "",
        basepri: "",
        faultmask: "",
        handler: "",
        pcSamples: []
    };
    if (!canWrite) return result;
    const restoreRunning = targetState === "running";
    try {
        if (restoreRunning) await changeHaltState(memory, true);
        for (const name of ["pc", "sp", "lr", "xpsr"]) result[name] = hex(await readCoreRegister(memory, name));
        const masks = await readCoreRegister(memory, "special");
        result.primask = hex(masks & 0xff);
        result.basepri = hex((masks >>> 8) & 0xff);
        result.faultmask = hex((masks >>> 16) & 0xff);
        result.handler = await exceptionHandler(memory, parseInt(result.xpsr, 16));
        for (let index = 0; restoreRunning && index < 4; index++) {
            await changeHaltState(memory, false);
            await delay(memory, 10);
            await changeHaltState(memory, true);
            result.pcSamples.push(hex(await readCoreRegister(memory, "pc")));
        }
    } finally {
        if (restoreRunning) {
            const cleanup = memory.forCleanup();
            if (stateOf(await readWord(cleanup, DHCSR)) === "halted") await changeHaltState(cleanup, false);
        }
    }
    return result;
}

module.exports = { controlCortexM, readChipInfoXrDap, readFaultInfoXrDap };
