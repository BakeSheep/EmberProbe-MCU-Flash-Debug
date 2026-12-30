"use strict";
const { withService } = require("./helpers/service-fixture");
const assert = require("assert");
const { assertFields, rejectsCode, throwsCode } = require("./helpers/assertions");
const { loadProvider } = require("./helpers/load-provider");
const { scenario } = require("./helpers/scenario");
const { ProbeConnectionService } = require("../src/services/probeConnectionService");
const { SamplingCoordinator } = require("../src/services/samplingCoordinator");
const { connectionIdentity } = require("../src/hardware/probeConnection");
const { WriteAuthorization, writeConnectionIdentity } = require("../src/writeAuthorization");
const { FirmwareRecord } = require("../src/services/firmwareRecord");
const { writePlan } = require("../src/services/agentPlans");

(async () => {
    const Provider = loadProvider();
    const provider = Object.create(Provider.prototype);
    let config = {
        debugger: "jlink.cfg",
        mcu: "stm32f1x.cfg",
        transport: "swd",
        probeSerial: "1234",
        adapterSpeedKhz: 100
    };
    provider._debugBridge = {};
    provider._probeConnectionService = new ProbeConnectionService({ getConfig: () => config });
    let writes = 0;
    const session = {
        options: { ...connectionIdentity(config), settingsIdentity: connectionIdentity(config) },
        writeAndVerify: async () => {
            writes++;
            return { before: [], after: [] };
        }
    };
    const plan = {
        elfResult: { elf: { sha256: "elf" } },
        items: [],
        connection: writeConnectionIdentity(session.options)
    };
    await provider._writes.execute(session, "test", plan);
    assert.strictEqual(writes, 1);
    await scenario(
        "Static XR-DAP write confirmations and queued transactions bind to the session and target epoch",
        async () => {
            const xr = {
                ...session,
                options: {
                    ...session.options,
                    backend: "xrdap",
                    configuredXrDapSpec: "",
                    xrdapSessionId: "A",
                    xrdapMemoryAp: 0
                },
                targetEpoch: 0
            };
            const original = {
                ...plan,
                connection: writeConnectionIdentity(xr.options),
                runtimeContext: provider._writes.runtimeContext(xr)
            };
            const auth = new WriteAuthorization(new Map());
            for (const [sessionId, epoch] of [
                ["A", 1],
                ["B", 0]
            ]) {
                const pending = auth.authorize(original).response.confirmationId;
                xr.options.xrdapSessionId = sessionId;
                xr.targetEpoch = epoch;
                const changed = { ...original, runtimeContext: provider._writes.runtimeContext(xr) };
                throwsCode(() => auth.authorize(changed, { confirmationId: pending }), "WRITE_CONFIRMATION_INVALID");
                await rejectsCode(provider._writes.execute(xr, "test", original), "WRITE_TARGET_CHANGED");
            }
            assert.strictEqual(writes, 1);
        }
    );
    provider.debugLaunch.managedServer = session;
    assert.deepStrictEqual(provider._writes.sessionConnection(provider._debugBridge), plan.connection);
    assert.deepStrictEqual(
        await provider._writes.prepareConnection(),
        plan.connection,
        "Agent write confirmation must bind to the managed debug server while DAP is between stop events"
    );
    provider.debugLaunch.managedServer = null;
    const unverified = { options: { selectionIdentity: { kind: "usb", anonymous: true, attachmentId: "" } } };
    throwsCode(() => provider._writes.assertSessionCurrent(unverified), "PROBE_IDENTITY_UNVERIFIED");
    provider.debugLaunch.managedServer = unverified;
    throwsCode(() => provider._writes.assertSessionCurrent(provider._debugBridge), "PROBE_IDENTITY_UNVERIFIED");
    provider.debugLaunch.managedServer = null;
    await rejectsCode(
        provider._writes.execute(session, "test", {
            ...plan,
            connection: { ...plan.connection, probeSerial: "5678" }
        }),
        "WRITE_CONNECTION_CHANGED"
    );
    config = { ...config, adapterSpeedKhz: 200 };
    await rejectsCode(provider._writes.execute(session, "test", plan), "PROBE_SESSION_STALE");
    assert.strictEqual(writes, 1, "no write reaches hardware after identity or settings change");
    const storage = new Map();
    const auth = new WriteAuthorization({
        get: (key) => storage.get(key),
        update: async (key, value) => storage.set(key, value)
    });
    await auth.trustWorkspace(plan);
    const legacy = { ...storage.get("agent.writeTrusted") };
    delete legacy.connection;
    storage.set("agent.writeTrusted", legacy);
    assert.strictEqual(auth.isTrusted(plan), false, "old ELF-only trust is invalidated");
    const dapPlan = { ...plan, connection: { kind: "dap", sessionId: "session-a", workspace: "workspace" } };
    const request = auth.authorize(dapPlan).response;
    throwsCode(
        () =>
            auth.authorize(
                { ...dapPlan, connection: { ...dapPlan.connection, sessionId: "session-b" } },
                { confirmationId: request.confirmationId }
            ),
        "WRITE_CONFIRMATION_INVALID"
    );
    throwsCode(() => auth.authorize({ ...plan, connection: null }), "WRITE_CONNECTION_REQUIRED");
    const verifyProvider = Object.create(Provider.prototype);
    const verifyConnection = writeConnectionIdentity({ kind: "dap", sessionId: "verify", workspace: "workspace" });
    verifyProvider._writes.sessionConnection = () => verifyConnection;
    const verifyItem = {
        requestedName: "value",
        name: "value",
        address: 0x20000000,
        type: "u32",
        bytes: [42, 0, 0, 0],
        value: 42,
        valueText: "42"
    };
    const verifyPlan = { elfResult: { elf: { sha256: "verify" } }, items: [verifyItem], connection: verifyConnection };
    const nativeProvider = Object.create(Provider.prototype);
    let nativeWrites = 0;
    const nativeSession = {
        options: {
            samplingBackend: "probe-rs",
            native: { vendorId: 1, productId: 2, serial: "serial", chip: "chip", elfSha256: "verify" },
            nativeConnectionId: "native-live"
        },
        capabilities: { write: true },
        writeAndVerify: async () => {
            nativeWrites++;
            return { before: [], after: [{ name: "value", bytes: verifyItem.bytes }], halted: false };
        }
    };
    nativeProvider._debugBridge = {};
    Object.defineProperty(nativeProvider, "_sampling", { value: { running: false, session: nativeSession } });
    nativeProvider._samplingConfiguration = { status: () => ({ backend: "probe-rs" }) };
    nativeProvider._probeConnectionService = { assertCurrent() {} };
    nativeProvider._resolveOpenOcdPath = async () => assert.fail("Native write resolved OpenOCD");
    nativeProvider._writeAuthorization = auth;
    let selectedElf = verifyPlan.elfResult;
    nativeProvider._writes.preparePlan = async (_values, selected, execute) => {
        assert.equal(selected, nativeSession);
        return execute({ elfResult: selectedElf, items: [verifyItem] }, null);
    };
    const nativeRequest = { values: [{ name: "value", value: 42 }] };
    await rejectsCode(nativeProvider._writes.writeAgentVariables(nativeRequest), "PROBE_SESSION_MISSING");
    nativeProvider._sampling.running = true;
    const nativeApproval = await nativeProvider._writes.writeAgentVariables(nativeRequest);
    assert.equal(nativeWrites, 0);
    assert.equal(nativeApproval.confirmationRequired, true);
    const nativeResult = await nativeProvider._writes.writeAgentVariables({
        ...nativeRequest,
        confirmationId: nativeApproval.confirmationId
    });
    assert.equal(nativeWrites, 1);
    assert.equal(nativeResult.source, "probe-rs");
    assert.equal(nativeResult.results[0].verified, true);
    await scenario("reject a rebuilt ELF before confirming or dispatching running probe-rs writes", async () => {
        const approved = await nativeProvider._writes.writeAgentVariables(nativeRequest);
        const connection = nativeProvider._writes.sessionConnection(nativeSession);
        selectedElf = { elf: { sha256: "rebuilt" } };
        const mismatch = { code: "DEBUG_ELF_SESSION_MISMATCH" };
        try {
            await assert.rejects(nativeProvider._writes.writeAgentVariables(nativeRequest), mismatch);
            await assert.rejects(
                nativeProvider._writes.writeAgentVariables({
                    ...nativeRequest,
                    confirmationId: approved.confirmationId
                }),
                mismatch
            );
            nativeProvider.debugLaunch.managedServer = nativeSession;
            nativeProvider._debugBridge.agentStatus = () => ({ state: "running" });
            await assert.rejects(nativeProvider._writes.writeAgentVariables(nativeRequest), mismatch);
            await assert.rejects(
                nativeProvider._writes.execute(nativeSession, "probe-rs", {
                    ...verifyPlan,
                    connection,
                    elfResult: selectedElf
                }),
                mismatch
            );
            assert.equal(nativeWrites, 1);
        } finally {
            nativeProvider.debugLaunch.managedServer = null;
            selectedElf = verifyPlan.elfResult;
        }
    });
    await scenario(
        "paused probe-rs writes bind to the DAP stop and allow a narrow write without sampling",
        async () => {
            const paused = Object.create(Provider.prototype);
            const calls = [];
            const byte = { ...verifyItem, type: "u8", bytes: [42] };
            const bridge = {
                activeSession: { id: "native-debug" },
                stopEpoch: 6,
                agentStatus: () => ({ state: "paused" }),
                canWritePaused: true,
                async writeAndVerify(items, _timeout, _checks, epoch) {
                    calls.push({ items, epoch });
                    return { before: [], after: [{ name: byte.name, bytes: byte.bytes }], halted: true };
                }
            };
            paused._debugBridge = bridge;
            Object.defineProperty(paused, "_sampling", { value: { running: false, session: null } });
            paused._samplingConfiguration = { status: () => ({ backend: "probe-rs" }) };
            paused._probeConnectionService = { assertCurrent() {} };
            paused._resolveOpenOcdPath = async () => assert.fail("Native DAP write resolved OpenOCD");
            paused.debugLaunch.managedServer = {
                options: {
                    ...nativeSession.options,
                    native: { ...nativeSession.options.native, elfSha256: verifyPlan.elfResult.elf.sha256 }
                }
            };
            paused._writeAuthorization = auth;
            paused._writes.preparePlan = async (_values, selected, execute) => {
                assert.equal(selected, null);
                return execute({ elfResult: verifyPlan.elfResult, items: [byte] }, null);
            };
            const stale = await paused._writes.writeAgentVariables(nativeRequest);
            assert.equal(stale.connection.kind, "dap");
            assert.equal(stale.connection.stopEpoch, 6);
            bridge.stopEpoch++;
            await rejectsCode(
                paused._writes.writeAgentVariables({ ...nativeRequest, confirmationId: stale.confirmationId }),
                "WRITE_CONFIRMATION_INVALID"
            );
            assert.deepEqual(calls, []);
            const approved = await paused._writes.writeAgentVariables(nativeRequest);
            const written = await paused._writes.writeAgentVariables({
                ...nativeRequest,
                confirmationId: approved.confirmationId
            });
            assert.equal(written.source, "debug-dap");
            assert.equal(written.results[0].verified, true);
            assert.deepEqual(calls, [{ items: [{ name: "value", address: byte.address, bytes: [42] }], epoch: 7 }]);

            const connection = paused._writes.sessionConnection(bridge);
            await rejectsCode(
                paused._writes.execute(bridge, "debug-dap", {
                    connection,
                    items: [byte],
                    elfResult: { elf: { sha256: "different" } }
                }),
                "DEBUG_ELF_SESSION_MISMATCH"
            );
            assert.equal(calls.length, 1);
        }
    );
    for (const halted of [false, true]) {
        let readBack = [42, 0, 0, 0];
        const verifySession = {
            writeAndVerify: async () => ({
                before: [{ name: "value", bytes: [1, 0, 0, 0] }],
                after: [{ name: "value", bytes: readBack }],
                halted
            })
        };
        const success = await verifyProvider._writes.execute(verifySession, "test", verifyPlan);
        assert.strictEqual(success.halted, halted);
        assert.strictEqual(success.results[0].verified, true);
        readBack = [41, 0, 0, 0];
        await assert.rejects(
            verifyProvider._writes.execute(verifySession, "test", verifyPlan),
            (error) =>
                error.code === "WRITE_VERIFY_FAILED" &&
                error.details.targetHaltedDuringWrite === halted &&
                error.details.results[0].readBack === 41 &&
                error.i18nKey === (halted ? "sb.writeVerifyFailedHalted" : "sb.writeVerifyFailedRunning") &&
                (halted
                    ? /while the target was halted/.test(error.message)
                    : /running firmware may have modified it right after the write/.test(error.message))
        );
    }

    const unreadableSession = {
        writeAndVerify: async () => ({
            before: [{ name: "value", bytes: [1, 0, 0, 0] }],
            after: [{ name: "value", bytes: null, diagnostic: { message: "incomplete data" } }],
            halted: false
        })
    };
    await assert.rejects(
        verifyProvider._writes.execute(unreadableSession, "test", verifyPlan),
        (error) =>
            error.code === "WRITE_READBACK_FAILED" &&
            error.i18nKey === "sb.writeReadBackFailed" &&
            /incomplete data/.test(error.i18nParams.msg) &&
            error.details.results[0].verified === false &&
            error.details.results[0].readBackError === "incomplete data",
        "a failed read-back must not be reported as firmware modifying the value"
    );

    const namedItem = { ...verifyItem, name: "_ZN3lab5valueE", requestedName: "_ZN3lab5valueE" };
    const namedPlan = {
        ...verifyPlan,
        elfResult: { ...verifyPlan.elfResult, symbols: [{ name: namedItem.name, displayName: "lab::value" }] },
        items: [namedItem]
    };
    const namedUnreadable = {
        writeAndVerify: async () => ({
            before: [],
            after: [{ name: namedItem.name, bytes: null, diagnostic: { message: "incomplete data" } }]
        })
    };
    await assert.rejects(verifyProvider._writes.execute(namedUnreadable, "test", namedPlan), (error) => {
        assert.strictEqual(error.i18nParams.msg, "lab::value: incomplete data");
        assert.strictEqual(error.details.results[0].resolvedName, namedItem.name);
        return error.code === "WRITE_READBACK_FAILED";
    });

    const runtimeProvider = Object.create(Provider.prototype);
    const writeCalls = [];
    const runtime = {
        ready: true,
        samplingEnabled: true,
        writeAndVerify: async (items) => {
            writeCalls.push(items);
            return {
                before: items.map((item) => ({ name: item.name, bytes: [0, 0, 0, 0] })),
                after: items.map((item) => ({ name: item.name, bytes: item.bytes })),
                halted: false
            };
        }
    };
    const debugBridge = {
        hasAnySession: true,
        hasSession: true,
        paused: false,
        canWrite: false,
        activeSession: { id: "runtime", configuration: {} },
        stopEpoch: 1,
        agentStatus() {
            return { state: this.paused ? "paused" : "running" };
        },
        status() {
            return { mode: this.paused ? "debug-paused-ready" : "debug-running-waiting", canWrite: this.canWrite };
        }
    };
    const runtimeElf = {
        elf: { path: "runtime.elf", sha256: "runtime" },
        memory: { sections: [{ name: ".data", flags: 3, addr: 0x20000000, size: 16 }] },
        symbols: [
            { name: "word", address: 0x20000000, size: 4, watchType: "u32", hasDwarfWriteType: true },
            { name: "byte", address: 0x20000004, size: 1, watchType: "u8", hasDwarfWriteType: true }
        ]
    };
    Object.assign(runtimeProvider, {
        _samplingCoordinator: new SamplingCoordinator(),
        _debugBridge: debugBridge,
        _livePanels: new Map(),
        _elfService: { invalidate() {} },
        readElfSymbols: () => runtimeElf,
        _t: (key) => key
    });
    Object.assign(runtimeProvider._agentOps, {
        withProbe: () => assert.fail("running writes must reuse the managed OpenOCD session")
    });
    Object.assign(runtimeProvider._writes, {
        sessionConnection: () => verifyConnection,
        prepareConnection: async () => verifyConnection
    });
    Object.assign(runtimeProvider.debugLaunch, { managedServer: runtime });
    Object.assign(runtimeProvider._elfView, { prepareLayouts: async () => {} });
    Object.assign(runtimeProvider._sampling, { intent: true, unlimitedEnabled: () => false });
    const uiWord = await runtimeProvider._writes.writeUiVariable("word", 42);
    assertFields(uiWord, { source: "debug-running-openocd", halted: false });
    assert.strictEqual(writeCalls.length, 1);
    await rejectsCode(runtimeProvider._writes.writeUiVariable("byte", 42), "RUNTIME_WRITE_DISABLED");
    assert.strictEqual(writeCalls.length, 1, "halting UI requests are refused before touching hardware");
    const runtimePlan = writePlan([{ name: "word", value: 43 }], () => runtimeProvider.readElfSymbols());
    runtimePlan.connection = verifyConnection;
    runtimeProvider._samplingCoordinator.setBackpressure(true);
    await rejectsCode(runtimeProvider._writes.execute(runtime, "test", runtimePlan), "RUNTIME_WRITE_DISABLED");
    runtimeProvider._samplingCoordinator.setBackpressure(false);
    await rejectsCode(
        runtimeProvider._writes.execute(runtime, "test", {
            ...runtimePlan,
            items: [{ ...runtimePlan.items[0], address: 0x20000100 }]
        }),
        "LIVE_ADDRESS_NOT_RAM"
    );
    assert.strictEqual(writeCalls.length, 1, "backpressure and RAM restrictions prevent hardware writes");

    runtimeProvider._writeAuthorization = new WriteAuthorization({ get: () => undefined, update: async () => {} });
    const values = [{ name: "word", value: 44 }];
    const requestWrite = await runtimeProvider._writes.writeAgentVariables({ values });
    assert.strictEqual(requestWrite.confirmationRequired, true);
    assert.strictEqual(writeCalls.length, 1);
    const agentWord = await runtimeProvider._writes.writeAgentVariables({
        values,
        confirmationId: requestWrite.confirmationId
    });
    assertFields(agentWord, { source: "debug-running-openocd", halted: false });
    assert.strictEqual(writeCalls.length, 2);
    const byteValues = [{ name: "byte", value: 1 }];
    const requestByte = await runtimeProvider._writes.writeAgentVariables({ values: byteValues });
    await rejectsCode(
        runtimeProvider._writes.writeAgentVariables({ values: byteValues, confirmationId: requestByte.confirmationId }),
        "RUNTIME_WRITE_DISABLED"
    );
    assert.strictEqual(writeCalls.length, 2);

    const normalWrite = runtime.writeAndVerify;
    for (const change of ["epoch", "selected-session", "server"]) {
        const active = debugBridge.activeSession;
        runtime.writeAndVerify = async (items) => {
            const result = await normalWrite(items);
            if (change === "epoch") debugBridge.stopEpoch++;
            else if (change === "selected-session") debugBridge.activeSession = { ...active, id: "other" };
            else runtimeProvider.debugLaunch.managedServer = null;
            return result;
        };
        await assert.rejects(
            runtimeProvider._writes.execute(runtime, "test", runtimePlan),
            (error) =>
                error.code === "DEBUG_STATE_CHANGED" &&
                error.i18nKey === "sb.writeTargetChanged.verified" &&
                error.details.written === true &&
                error.details.verified === true &&
                error.details.results.length === runtimePlan.items.length
        );
        debugBridge.activeSession = active;
        runtimeProvider.debugLaunch.managedServer = runtime;
    }
    for (const writtenItems of [0, 1]) {
        runtime.writeAndVerify = async () => {
            throw Object.assign(new Error("Runtime read was cancelled by a target state change"), {
                code: "LIVE_READ_CANCELLED",
                details: { writtenItems, totalItems: 1 }
            });
        };
        await assert.rejects(
            runtimeProvider._writes.execute(runtime, "test", runtimePlan),
            (error) =>
                error.code === "DEBUG_STATE_CHANGED" &&
                error.i18nKey === `sb.writeTargetChanged.${writtenItems ? "unverified" : "notWritten"}` &&
                error.retryable === !writtenItems &&
                error.details.written === !!writtenItems &&
                error.details.verified === false &&
                !/Runtime read/.test(error.message),
            "cancelled runtime writes report whether target memory changed"
        );
    }
    runtime.writeAndVerify = normalWrite;
    debugBridge.paused = true;
    debugBridge.canWrite = true;
    debugBridge.writeAndVerify = async (items) => ({ ...(await normalWrite(items)), halted: true });
    const postedStatuses = [];
    runtimeProvider._postConsumerStatuses = (status) => postedStatuses.push(status);
    const pausedWrite = await runtimeProvider._writes.writeUiVariable("byte", 2);
    assertFields(pausedWrite, { source: "debug-dap", halted: true });
    assert.deepStrictEqual(postedStatuses, [], "a paused UI write never gates the write controls mid-drag");
    delete runtimeProvider._postConsumerStatuses;
    const blockedProvider = Object.create(Provider.prototype);
    blockedProvider._debugBridge = { canWrite: false };
    blockedProvider._t = (key) => key;
    const blockedWriteCount = writeCalls.length;
    for (const [status, key] of [
        [{ intentEnabled: false }, "sb.writeNeedSampling"],
        [{ intentEnabled: true, mode: "debug-paused-reading" }, "live.dapReading"],
        [{ intentEnabled: true, mode: "debug-paused-reading", key: "live.dapFailed" }, "live.dapFailed"],
        [{ intentEnabled: true, mode: "debug-paused-ready" }, "sb.writeDebuggerUnsupported"],
        [{ intentEnabled: true, mode: "debug-session-conflict" }, "live.debugConflict"],
        [{ intentEnabled: true, connectionStale: true }, "sb.writeConnectionChanged"],
        [{ intentEnabled: true, pauseReason: "archive_backpressure" }, "sb.writeArchiveBusy"],
        [{ intentEnabled: true }, "sb.writeUnavailable"]
    ]) {
        blockedProvider._sampling.status = () => ({ canWrite: false, ...status });
        await assert.rejects(blockedProvider._writes.writeUiVariable("word", 42), { i18nKey: key, message: key });
    }
    assert.strictEqual(writeCalls.length, blockedWriteCount, "reporting a blocked reason never performs a write");

    // UI writes with an ELF that differs from the last programmed firmware need an explicit choice.
    const prompts = [];
    let answer;
    const PromptProvider = loadProvider({
        window: {
            showWarningMessage: async (message, options, ...choices) => {
                prompts.push({ message, options, choices });
                return answer;
            }
        }
    });
    const flashed = (sha256) => new FirmwareRecord({ get: () => ({ sha256 }) });
    // Its own write controller, so the prompt comes from this provider's vscode.
    const prompting = Object.assign(Object.create(PromptProvider.prototype), runtimeProvider, {
        _firmwareRecord: flashed("flashed"),
        _writeExecution: null
    });
    Object.assign(prompting._writes, {
        sessionConnection: () => verifyConnection,
        prepareConnection: async () => verifyConnection
    });
    const mismatchWrites = writeCalls.length;
    await assert.rejects(prompting._writes.writeUiVariable("word", 7, { requestedAt: Date.now() }), {
        code: "ELF_TARGET_MISMATCH",
        i18nKey: "sb.writeFirmwareMismatchDeclined"
    });
    assert.strictEqual(prompts.length, 1);
    assert.strictEqual(prompts[0].options.modal, true);
    assert.deepStrictEqual(prompts[0].choices, ["sb.writeFirmwareMismatchAnyway"]);
    assert.strictEqual(writeCalls.length, mismatchWrites, "a declined mismatch never writes");
    await rejectsCode(prompting._writes.writeUiVariable("word", 7, { requestedAt: 0 }), "ELF_TARGET_MISMATCH");
    assert.strictEqual(prompts.length, 1, "writes queued while declining are not prompted again");
    answer = "sb.writeFirmwareMismatchAnyway";
    await prompting._writes.writeUiVariable("word", 7, { requestedAt: Date.now() + 1 });
    assert.strictEqual(prompts.length, 2);
    assert.strictEqual(writeCalls.length, mismatchWrites + 1);
    await prompting._writes.writeUiVariable("word", 8);
    assert.strictEqual(prompts.length, 2, "the choice covers later writes with the same ELF digest");
    runtimeElf.elf.sha256 = "rebuilt";
    answer = undefined;
    await rejectsCode(
        prompting._writes.writeUiVariable("word", 9, { requestedAt: Date.now() + 2 }),
        "ELF_TARGET_MISMATCH"
    );
    assert.strictEqual(prompts.length, 3, "a different ELF digest asks again");
    prompting._firmwareRecord = flashed("rebuilt");
    await prompting._writes.writeUiVariable("word", 9);
    assert.strictEqual(prompts.length, 3, "matching firmware writes without a prompt");
    runtimeElf.elf.sha256 = "runtime";

    await scenario(
        "A1: real registry, composition, WriteExecution and LiveWatch block stale OpenOCD and XR-DAP sessions after A->B->A",
        async () => {
            const { createServices } = require("../src/composition");
            const { WriteExecution } = require("../src/services/writeExecution");
            const { LiveWatchController } = require("../src/services/liveWatchController");
            await withService(async (svcFixture) => {
                const cfg = {
                    backend: "openocd",
                    probe: "cmsis-dap.cfg",
                    debugger: "cmsis-dap.cfg",
                    target: "stm32f4x.cfg",
                    mcu: "stm32f4x.cfg",
                    transport: "swd",
                    probeSerial: "SER01",
                    adapterSpeedKhz: 1000,
                    "xrdap.spec": ""
                };
                const vscode = {
                    ...svcFixture.vscode,
                    workspace: {
                        ...svcFixture.vscode.workspace,
                        getConfiguration: () => ({
                            get: (key, fallback) => (Object.hasOwn(cfg, key) ? cfg[key] : fallback)
                        })
                    }
                };
                const host = {
                    _commandContext: () => ({ cwd: svcFixture.temp, folder: vscode.workspace.workspaceFolders[0] }),
                    _t: (k) => k,
                    _lang: "en",
                    _postProbeOperationStatus() {},
                    _postConsumerStatuses() {},
                    _postPeripheralDebugStatus() {},
                    _syncDebugSampleContext() {},
                    _postLive() {},
                    updateView() {},
                    _livePanels: new Map(),
                    debugLaunch: {},
                    _sampling: { intent: false, running: false, peripheralsChanged() {}, invalidateConsumerTypes() {} },
                    _connectedProbes: {
                        selection: () => ({ get: () => null }),
                        assertDriverIdle() {},
                        reveal() {},
                        refresh: async () => {}
                    },
                    _agentOps: { withProbe: (h) => h({ session: null, source: "test" }) },
                    readElfSymbols: () => ({ symbols: [], memory: { sections: [] } })
                };
                const context = {
                    ...svcFixture.context,
                    extensionPath: svcFixture.temp,
                    globalStorageUri: { fsPath: svcFixture.temp }
                };
                const realServices = createServices(host, context, { vscode });
                host._configurationStore = realServices.configurationStore;
                host._backendRouter = realServices.backendRouter;
                host._backendRegistry = realServices.backendRegistry;
                host._probeConnectionService = realServices.probeConnectionService;
                host._debugBridge = realServices.debugBridge;
                host._samplingCoordinator = realServices.samplingCoordinator;
                host._writes = new WriteExecution(host, { vscode });
                await context.workspaceState.update("mcu.debugger", "cmsis-dap.cfg");
                await context.workspaceState.update("mcu.core", "stm32f4x.cfg");

                const makeSession = (extraOptions = {}) => {
                    let transportCalls = 0;
                    const snap = realServices.probeConnectionService.getConfig();
                    const session = {
                        options: {
                            backendId: "openocd",
                            probe: snap.debugger,
                            target: snap.mcu,
                            transport: snap.transport,
                            probeSerial: snap.probeSerial,
                            adapterSpeedKhz: snap.adapterSpeedKhz,
                            openocd: snap.openocdPath,
                            settingsIdentity: connectionIdentity(snap),
                            ...extraOptions
                        },
                        targetEpoch: 1,
                        writeAndVerify: async () => {
                            transportCalls++;
                            return { before: [], after: [] };
                        },
                        get transportCalls() {
                            return transportCalls;
                        }
                    };
                    return session;
                };

                const oldOpenOcd = makeSession();
                const oldPlan = {
                    elfResult: { elf: { sha256: "e1" } },
                    items: [],
                    connection: writeConnectionIdentity(oldOpenOcd.options)
                };
                await host._writes.execute(oldOpenOcd, "test", oldPlan);
                assert.strictEqual(oldOpenOcd.transportCalls, 1);

                const oldXrDap = makeSession({
                    backendId: "xrdap",
                    backend: "xrdap",
                    configuredXrDapSpec: "",
                    xrdapSessionId: "xr-1",
                    xrdapMemoryAp: 0
                });
                const oldXrPlan = {
                    elfResult: { elf: { sha256: "e1" } },
                    items: [],
                    connection: writeConnectionIdentity(oldXrDap.options),
                    runtimeContext: host._writes.runtimeContext(oldXrDap)
                };
                await host._writes.execute(oldXrDap, "test", oldXrPlan);
                assert.strictEqual(oldXrDap.transportCalls, 1);

                // Transition A (1000) -> B (2000), mark stale, check while B, then restore B -> A (1000).
                cfg.adapterSpeedKhz = 2000;
                realServices.probeConnectionService.markConfigurationChanged([oldOpenOcd, oldXrDap]);
                await rejectsCode(host._writes.execute(oldOpenOcd, "test", oldPlan), "PROBE_SESSION_STALE");
                throwsCode(
                    () => realServices.peripheralAccessService.assertCurrent(oldOpenOcd, true),
                    "PROBE_SESSION_STALE"
                );

                cfg.adapterSpeedKhz = 1000;
                throwsCode(() => host._writes.sessionConnection(oldOpenOcd), "PROBE_SESSION_STALE");
                await rejectsCode(host._writes.execute(oldOpenOcd, "test", oldPlan), "PROBE_SESSION_STALE");
                throwsCode(
                    () => realServices.peripheralAccessService.assertCurrent(oldOpenOcd, true),
                    "PROBE_SESSION_STALE"
                );
                throwsCode(() => host._writes.sessionConnection(oldXrDap), "PROBE_SESSION_STALE");
                await rejectsCode(host._writes.execute(oldXrDap, "test", oldXrPlan), "PROBE_SESSION_STALE");
                throwsCode(
                    () => realServices.peripheralAccessService.assertCurrent(oldXrDap, true),
                    "PROBE_SESSION_STALE"
                );
                assert.strictEqual(oldOpenOcd.transportCalls, 1, "stale OpenOCD write must not reach transport");
                assert.strictEqual(oldXrDap.transportCalls, 1, "stale XR-DAP write must not reach transport");

                // UI LiveWatchController status agrees with Agent WriteExecution.
                const lw = new LiveWatchController(host, { vscode });
                host._sampling = lw;
                lw.session = oldOpenOcd;
                const uiStatus = lw.status();
                assertFields(uiStatus, { canWrite: false, connectionStale: true });
                assert.strictEqual(uiStatus.diagnostic?.code, "PROBE_SESSION_STALE");

                // Reconnecting creates a fresh session that succeeds cleanly with restored config A.
                const freshOpenOcd = makeSession();
                await host._writes.execute(freshOpenOcd, "test", oldPlan);
                assert.strictEqual(freshOpenOcd.transportCalls, 1);
                assert.doesNotThrow(() => realServices.peripheralAccessService.assertCurrent(freshOpenOcd, true));

                let current = true;
                realServices.backendRegistry.register({
                    id: "custom-bus",
                    displayName: "Custom Bus",
                    activationMode: "workspace-selected",
                    transportKinds: ["tcp"],
                    isConnectionCurrent: () => current,
                    facets: {}
                });
                const checkPeripheral = () =>
                    realServices.peripheralAccessService.assertCurrent({ options: { backendId: "custom-bus" } }, false);
                checkPeripheral();
                current = false;
                throwsCode(checkPeripheral, "PROBE_CONFIGURATION_CHANGED");

                realServices.probeConnectionService.dispose();
                await realServices.chartHistory.dispose();
                await realServices.samplingArchive.dispose();
            });
        }
    );
    console.log("Write connection binding, verification, managed routing and approval tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
