"use strict";
const assert = require("assert");
const { assertFields } = require("./helpers/assertions");
const { FaultService } = require("../src/services/faultService");
const { withService } = require("./helpers/service-fixture");
(async () => {
    const { scenario } = require("./helpers/scenario");
    await scenario("Standalone fault reads reject non-ARM ELF before yielding RTT", async () => {
        const { AgentOperations } = require("../src/services/agentOperations");
        const calls = [];
        const ops = new AgentOperations(
            {
                _backendRouter: {
                    requireOperation: () => ({ facet: { read: () => calls.push("read") } }),
                    assertOperationCurrent() {}
                },
                _elfService: { load: async () => ({ elf: { machine: 243 } }) },
                _probeCoordinator: new (require("../src/probeCoordinator").ProbeCoordinator)(),
                _sampling: {},
                debugLaunch: { liveSession: () => false },
                _rtt: { yieldOwnSession: () => calls.push("yield") },
                _commandContext: () => ({})
            },
            { vscode: {} }
        );
        await assert.rejects(ops.readFault(), { code: "FAULT_READ_UNSUPPORTED" });
        assert.deepStrictEqual(calls, []);
    });
    await withService(async (fixture) => {
        const fault = new FaultService(
            {
                readFaultInfo: async () => ({
                    values: { cfsr: 1 },
                    targetState: "halted",
                    registers: {},
                    pc: "0x08000104",
                    lr: "0x08000200",
                    sp: "0x20001000",
                    xpsr: "0x01000000"
                }),
                decodeFaultRegisters: () => ({ faultDetected: true, faults: ["IACCVIOL"], exception: "HardFault" })
            },
            {
                nearestFunction: (_functions, address) => (address === 0x08000104 ? { name: "main", offset: 4 } : null)
            }
        );
        const faultResult = await fault.read({}, () => [{ name: "main" }]);
        assertFields(faultResult, { pcSymbol: "main+0x4", faultDetected: true });
        assert.strictEqual(faultResult.stall, undefined, "no samples, no stall verdict");

        // A hang inside an interrupt: IPSR names the vector, the vector table entry names the handler, and PC samples
        // that stay within a few instructions mark a tight loop
        const faultInfo = require("../src/faultInfo");
        const functions = [
            // Sorted by address, as nearestFunction expects
            { name: "UART7_IRQHandler", address: 0x08000c40, size: 0x20 },
            { name: "Default_Handler", address: 0x08000d00, size: 0x4 },
            { name: "main", address: 0x08001000, size: 0x200 },
            { name: "HAL_DMA_Abort", address: 0x08004a00, size: 0x80 }
        ];
        const nearestFunction = require("../src/elfSymbols").nearestFunction;
        const stuck = (raw) =>
            new FaultService(
                { ...faultInfo, readFaultInfo: async () => ({ values: { cfsr: 0, hfsr: 0, icsr: 0x57 }, ...raw }) },
                { nearestFunction }
            ).read({}, () => functions);
        const irq = await stuck({
            targetState: "running",
            registers: {},
            pc: "0x08004A1C",
            lr: "0x08000C51",
            xpsr: "0x61000057",
            basepri: "0x50",
            primask: "0x00",
            handler: "0x08000C41",
            pcSamples: ["0x08004A18", "0x08004A1C", "0x08004A20"]
        });
        assert.strictEqual(irq.faultDetected, false);
        assert.strictEqual(irq.execution.mode, "handler");
        assertFields(irq.execution.exception, { name: "UART7_IRQn", handler: "UART7_IRQHandler", irq: 71 });
        assert.deepStrictEqual(irq.execution.masks, { basepri: 0x50, primask: 0 });
        assert.strictEqual(irq.stall.verdict, "tightLoop");
        assert.strictEqual(irq.stall.samples[0].symbol, "HAL_DMA_Abort+0x1C");
        assert.strictEqual(irq.stall.samples.length, 4);

        const unhandled = await stuck({ pc: "0x08000D00", xpsr: "0x01000025", handler: "0x08000D01", pcSamples: [] });
        assertFields(unhandled.execution.exception, { name: "IRQ21", handler: "Default_Handler" });
        assert.strictEqual(unhandled.stall, undefined, "a target that was already halted has no samples");

        const moving = await stuck({ pc: "0x08001010", xpsr: "0x01000000", pcSamples: ["0x08004A10", "0x08001100"] });
        assert.strictEqual(moving.execution.mode, "thread");
        assert.strictEqual(moving.stall.verdict, "progressing");
        const sameFunction = await stuck({ pc: "0x08001010", xpsr: "0x01000000", pcSamples: ["0x080011F0"] });
        assert.strictEqual(sameFunction.stall.verdict, "sameFunction");
        const unsymbolized = await stuck({ pc: "0x08100000", xpsr: "0x01000000", pcSamples: ["0x08100400"] });
        assert.strictEqual(unsymbolized.stall.verdict, "unknown");

        // Distinct small functions within 64 bytes of each other must be classified as progressing, not tightLoop.
        const closeFunctions = [
            { name: "fnA", address: 0x08002000, size: 0x10 },
            { name: "fnB", address: 0x08002010, size: 0x10 }
        ];
        const closeMoving = await new FaultService(
            {
                ...faultInfo,
                readFaultInfo: async () => ({
                    values: { cfsr: 0, hfsr: 0, icsr: 0 },
                    pc: "0x08002004",
                    xpsr: "0x01000000",
                    pcSamples: ["0x08002014"]
                })
            },
            { nearestFunction }
        ).read({}, () => closeFunctions);
        assert.strictEqual(closeMoving.stall.verdict, "progressing");

        // Paused debug fault read decodes SCB fault registers and CPU registers over DAP.
        const { readPausedDebugFault } = require("../src/services/faultService");
        const icsrBuf = Buffer.alloc(8);
        icsrBuf.writeUInt32LE(0x00000003, 0); // HardFault
        icsrBuf.writeUInt32LE(0x08000000, 4); // VTOR
        const faultBuf = Buffer.alloc(24);
        faultBuf.writeUInt32LE(0x00008200, 4); // CFSR: PRECISERR + BFARVALID
        faultBuf.writeUInt32LE(0x40000000, 8); // HFSR: FORCED
        faultBuf.writeUInt32LE(0x2000fffc, 20); // BFAR
        const vecBuf = Buffer.alloc(4);
        vecBuf.writeUInt32LE(0x08000d01, 0);
        const pausedSession = {
            id: "dbg-1",
            type: "emberprobe",
            async customRequest(cmd, params) {
                if (cmd === "readMemory") {
                    const addr = parseInt(params.memoryReference, 16);
                    if (addr === 0xe000ed04) return { data: icsrBuf.toString("base64") };
                    if (addr === 0xe000ed24) return { data: faultBuf.toString("base64") };
                    if (addr === 0x0800000c) return { data: vecBuf.toString("base64") };
                }
                if (cmd === "threads") return { threads: [{ id: 1 }] };
                if (cmd === "stackTrace") return { stackFrames: [{ id: 0 }] };
                if (cmd === "scopes") return { scopes: [{ name: "Registers", variablesReference: 7 }] };
                if (cmd === "variables")
                    return {
                        variables: [
                            { name: "pc", value: "0x08001004" },
                            { name: "xpsr", value: "0x01000003" }
                        ]
                    };
                return {};
            }
        };
        const pausedFault = await readPausedDebugFault(
            { activeSession: pausedSession, paused: true, stopEpoch: 1, inspectionEpoch: 0, threadId: 1 },
            { functionsProvider: () => functions }
        );
        assert.strictEqual(pausedFault.targetState, "halted");
        assert.strictEqual(pausedFault.faultDetected, true);
        assert.strictEqual(pausedFault.pcSymbol, "main+0x4");
        assert(pausedFault.faults.some((f) => f.flag === "PRECISERR" && f.faultAddress === "0x2000FFFC"));
        assert.strictEqual(pausedFault.execution.exception.handler, "Default_Handler");

        // Register scope also matches via DAP presentationHint: "registers" when the display name is localized.
        const localizedSession = {
            ...pausedSession,
            async customRequest(cmd, params) {
                if (cmd === "scopes")
                    return { scopes: [{ name: "CPU 寄存器", presentationHint: "registers", variablesReference: 7 }] };
                return pausedSession.customRequest(cmd, params);
            }
        };
        const localizedFault = await readPausedDebugFault(
            { activeSession: localizedSession, paused: true, stopEpoch: 1, inspectionEpoch: 0, threadId: 1 },
            { functionsProvider: () => functions }
        );
        assert.strictEqual(localizedFault.pcSymbol, "main+0x4");

        // Non-Cortex-M targets fail fast with FAULT_READ_UNSUPPORTED instead of reading ARM SCB addresses.
        let readMemoryCalled = false;
        const guardSession = {
            id: "dbg-riscv",
            type: "emberprobe",
            async customRequest(cmd) {
                if (cmd === "readMemory") readMemoryCalled = true;
                return {};
            }
        };
        await assert.rejects(
            readPausedDebugFault(
                { activeSession: guardSession, paused: true, stopEpoch: 1, inspectionEpoch: 0, threadId: 1 },
                { elfService: { cache: { elf: { machine: 243 } } } }
            ),
            { code: "FAULT_READ_UNSUPPORTED" }
        );
        await assert.rejects(
            readPausedDebugFault(
                {
                    activeSession: { ...guardSession, configuration: { mcu: "esp32c3.cfg" } },
                    paused: true,
                    stopEpoch: 1,
                    inspectionEpoch: 0,
                    threadId: 1
                },
                {}
            ),
            { code: "FAULT_READ_UNSUPPORTED" }
        );
        assert.strictEqual(readMemoryCalled, false, "non-Cortex-M targets must never read ARM SCB addresses");
    });
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
