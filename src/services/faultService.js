"use strict";

class FaultService {
    constructor(faultInfo, elfSymbols) {
        this.faultInfo = faultInfo;
        this.elfSymbols = elfSymbols;
    }

    async read(options, functionsProvider, read = () => this.faultInfo.readFaultInfo(options)) {
        const raw = await read();
        const decoded = this.faultInfo.decodeFaultRegisters(raw.values);
        let pcSymbol = "";
        let lrSymbol = "";
        let pcSymbolRaw = "";
        let lrSymbolRaw = "";
        let symbolication = "ok";
        // symbolize returns the readable display name, the raw (mangled) name for cross-checking and the function
        let symbolize = (_hex) => ({ display: "", raw: "", function: "" });
        try {
            const functions = functionsProvider() || [];
            symbolize = (hex) => {
                const fn = this.elfSymbols.nearestFunction(functions, parseInt(hex, 16));
                if (!fn) return { display: "", raw: "", function: "" };
                const off = `+0x${fn.offset.toString(16).toUpperCase()}`;
                return {
                    display: `${fn.displayName || fn.name}${off}`,
                    raw: `${fn.name}${off}`,
                    function: fn.displayName || fn.name
                };
            };
            if (raw.pc) {
                const s = symbolize(raw.pc);
                pcSymbol = s.display;
                pcSymbolRaw = s.raw;
            }
            if (raw.lr) {
                const s = symbolize(raw.lr);
                lrSymbol = s.display;
                lrSymbolRaw = s.raw;
            }
        } catch {
            symbolication = "unavailable";
        }
        const execution = this.execution(raw, symbolize);
        return {
            targetState: raw.targetState,
            registers: raw.registers,
            faultDetected: decoded.faultDetected,
            faults: decoded.faults,
            exception: decoded.exception,
            pc: raw.pc,
            sp: raw.sp,
            lr: raw.lr,
            xpsr: raw.xpsr,
            pcSymbol,
            lrSymbol,
            pcSymbolRaw,
            lrSymbolRaw,
            symbolication,
            ...(execution ? { execution } : {}),
            ...(raw.pcSamples?.length ? { stall: stallVerdict(raw.pc, raw.pcSamples, symbolize) } : {})
        };
    }

    // Where the halted core was executing: thread or handler mode, the exception and its handler from the vector table
    // (named by the ELF, e.g. UART7_IRQHandler or Default_Handler for an unhandled interrupt) and the interrupt masks
    execution(raw, symbolize) {
        const context = this.faultInfo.decodeExecutionContext?.(raw);
        if (!context) return null;
        if (context.mode === "handler" && raw.handler) {
            const handler = symbolize(raw.handler);
            context.exception.handlerAddress = raw.handler;
            if (handler.function) {
                context.exception.handler = handler.function;
                if (context.exception.irq !== undefined && /_IRQHandler$/.test(handler.function))
                    context.exception.name = handler.function.replace(/_IRQHandler$/, "_IRQn");
            }
        }
        return context;
    }
}

// PC samples taken while resuming briefly between halts: all in one function means the core keeps executing it (a
// wait loop or an endless loop), different functions mean the firmware is still making progress
function stallVerdict(pc, samples, symbolize) {
    const all = [pc, ...samples].filter(Boolean);
    const entries = all.map((address) => ({ pc: address, symbol: symbolize(address).display }));
    const functions = all.map((address) => symbolize(address).function);
    const addresses = all.map((address) => parseInt(address, 16));
    const span = Math.max(...addresses) - Math.min(...addresses);
    if (functions.every(Boolean)) {
        const distinct = new Set(functions).size;
        if (distinct > 1) return { verdict: "progressing", samples: entries };
        return { verdict: span <= 64 ? "tightLoop" : "sameFunction", samples: entries };
    }
    const verdict = span <= 64 ? "tightLoop" : "unknown";
    return { verdict, samples: entries };
}

const EM_ARM = 40;
const NON_CORTEX_M_TARGET = /(?:riscv|rv32|rv64|esp32|xtensa|avr|mips|aarch64|cortex-a|cortex-r)/i;

function assertCortexMTarget(session, elfService, loaded = undefined) {
    const machine =
        loaded?.elf?.machine ??
        elfService?.cache?.result?.elf?.machine ??
        elfService?.cache?.elf?.machine ??
        elfService?.lastResult?.elf?.machine;
    if (typeof machine === "number" && machine !== EM_ARM) {
        throw Object.assign(new Error(`fault_read requires an ARM Cortex-M target (ELF machine=${machine})`), {
            code: "FAULT_READ_UNSUPPORTED",
            category: "backend",
            retryable: false
        });
    }
    const cfg = session?.configuration || {};
    const targetHint = [cfg.device, cfg.mcu, cfg.target, cfg.configFiles].flat().filter(Boolean).join(" ");
    if (targetHint && NON_CORTEX_M_TARGET.test(targetHint)) {
        throw Object.assign(new Error("fault_read is only supported on ARM Cortex-M targets"), {
            code: "FAULT_READ_UNSUPPORTED",
            category: "backend",
            retryable: false
        });
    }
}

async function readPausedDebugFault(bridge, { faultService, elfService, functionsProvider }) {
    const { unwrapResponse } = require("./debugSessionBridge");
    const faultInfo = require("../faultInfo");
    const elfSymbols = require("../elfSymbols");
    const session = bridge.activeSession;
    const epoch = bridge.stopEpoch;
    const inspectionEpoch = bridge.inspectionEpoch || 0;
    const guard = () => {
        if (
            session !== bridge.activeSession ||
            !bridge.paused ||
            bridge.transitionKind ||
            bridge.writing ||
            bridge.replBusy ||
            epoch !== bridge.stopEpoch ||
            inspectionEpoch !== (bridge.inspectionEpoch || 0)
        ) {
            throw Object.assign(new Error("Debugger context changed during fault read"), {
                code: "DEBUG_INSPECTION_STALE"
            });
        }
    };
    const readBlock = async (address, count) => {
        guard();
        const res = unwrapResponse(
            await session.customRequest("readMemory", {
                memoryReference: `0x${(address >>> 0).toString(16).toUpperCase().padStart(8, "0")}`,
                count
            })
        );
        guard();
        return Buffer.from(res?.data || "", "base64");
    };
    const elfLoad = elfService?.load?.().catch(() => null);
    await elfLoad;
    assertCortexMTarget(session, elfService);
    const [icsrBlock, faultBlock] = await Promise.all([readBlock(0xe000ed04, 8), readBlock(0xe000ed24, 24)]);
    const values = {};
    const registers = {};
    const put = (key, buf, offset) => {
        if (buf.length < offset + 4) return;
        const word = buf.readUInt32LE(offset) >>> 0;
        values[key] = word;
        registers[key] = `0x${word.toString(16).toUpperCase().padStart(8, "0")}`;
    };
    put("icsr", icsrBlock, 0);
    const vtor = icsrBlock.length >= 8 ? icsrBlock.readUInt32LE(4) >>> 0 : null;
    put("shcsr", faultBlock, 0);
    put("cfsr", faultBlock, 4);
    put("hfsr", faultBlock, 8);
    put("dfsr", faultBlock, 12);
    put("mmfar", faultBlock, 16);
    put("bfar", faultBlock, 20);
    const raw = {
        targetState: "halted",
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
    try {
        const threadsRes = unwrapResponse(await session.customRequest("threads", {}));
        guard();
        const threadId = bridge.threadId ?? threadsRes?.threads?.[0]?.id;
        if (Number.isInteger(threadId) && threadId >= 1) {
            const stackRes = unwrapResponse(
                await session.customRequest("stackTrace", { threadId, startFrame: 0, levels: 1 })
            );
            guard();
            const frameId = stackRes?.stackFrames?.[0]?.id;
            if (Number.isInteger(frameId)) {
                const scopesRes = unwrapResponse(await session.customRequest("scopes", { frameId }));
                guard();
                const regScope = (scopesRes?.scopes || []).find(
                    (s) =>
                        s.variablesReference &&
                        (s.presentationHint === "registers" || /register/i.test(String(s.name || "")))
                );
                if (regScope) {
                    const varsRes = unwrapResponse(
                        await session.customRequest("variables", {
                            variablesReference: regScope.variablesReference,
                            start: 0,
                            count: 100
                        })
                    );
                    guard();
                    for (const item of varsRes?.variables || []) {
                        const key = String(item.name || "").toLowerCase();
                        const hexMatch = String(item.value || "").match(/0x[0-9a-f]+/i);
                        if (hexMatch && Object.hasOwn(raw, key) && !raw[key]) {
                            const parsed = parseInt(hexMatch[0], 16) >>> 0;
                            raw[key] = `0x${parsed.toString(16).toUpperCase().padStart(8, "0")}`;
                        }
                    }
                }
            }
        }
    } catch (error) {
        if (error?.code === "DEBUG_INSPECTION_STALE") throw error;
    }
    const xpsrNum = raw.xpsr ? parseInt(raw.xpsr, 16) >>> 0 : null;
    const ipsr = xpsrNum !== null ? xpsrNum & 0x1ff : (values.icsr ?? 0) & 0x1ff;
    if (ipsr >= 2 && vtor !== null) {
        try {
            const vec = await readBlock(((vtor & 0xffffff80) + 4 * ipsr) >>> 0, 4);
            if (vec.length >= 4)
                raw.handler = `0x${(vec.readUInt32LE(0) >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
        } catch (error) {
            if (error?.code === "DEBUG_INSPECTION_STALE") throw error;
        }
    }
    await elfLoad;
    const service = faultService || new FaultService(faultInfo, elfSymbols);
    return service.read({}, functionsProvider, async () => raw);
}

module.exports = { assertCortexMTarget, FaultService, readPausedDebugFault };
