"use strict";
const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { loadProvider } = require("./helpers/load-provider");
const { ProbeInventoryService } = require("../src/services/probeInventoryService");
const { SELECTED_PROBE_KEY, LEGACY_SUCCESS_KEY } = require("../src/services/probeSelectionStore");
const { ProbeConnectionService } = require("../src/services/probeConnectionService");
const { reportTargetMismatch, targetMismatchError } = require("../src/chip/targetIdentity");
const { ProbeCoordinator } = require("../src/probeCoordinator");
const { createAgentRoutes } = require("../src/services/agentRoutes");

function jlink(serial, service = "jlink") {
    const id = `USB\\VID_1366&PID_0101\\${serial.padStart(12, "0")}`;
    return {
        id,
        family: "jlink",
        name: "J-Link",
        serial,
        vid: "1366",
        pid: "0101",
        interfaces: [{ instanceId: id, name: "J-Link", service, driverProvider: "SEGGER", driverInf: "oem12.inf" }]
    };
}
const dap = (id, serial = "") => ({ id, family: "cmsis-dap", name: "CMSIS-DAP", serial, serialSource: "usb" });

async function main() {
    const first = jlink("1234");
    const second = jlink("5678", "WinUSB");
    const anonymous = dap("USB\\VID_C251&PID_F001\\1&A");
    let inventory = { available: true, devices: [first, second, anonymous] };
    const settings = { probeSerial: "" };
    const messages = [];
    const notices = [];
    const state = new Map([["mcu.debugger", "jlink.cfg"]]);
    let failWrite = false;
    const Provider = loadProvider({
        workspace: { getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }) },
        window: { showInformationMessage: (message) => notices.push(message), showWarningMessage: async () => {} }
    });
    const provider = Object.create(Provider.prototype);
    provider._context = {
        workspaceState: {
            get: (key) => state.get(key),
            update: async (key, value) => {
                if (failWrite && key === SELECTED_PROBE_KEY) throw new Error("workspace state is read-only");
                if (value === undefined) state.delete(key);
                else state.set(key, value);
            }
        }
    };
    provider._webviewView = { webview: { postMessage: (message) => messages.push(message) } };
    provider._t = (key) => key;
    provider._assertConnectionEditable = () => {};
    provider.updateView = async () => {};
    provider._probeDriverService = { reconcileInventory: async (value) => value };
    provider._connectedProbes.inventoryService = new ProbeInventoryService({
        listProbes: async () => inventory,
        reconcile: (value) => provider._probeDriverService.reconcileInventory(value),
        platform: "win32",
        arch: "x64"
    });
    provider._probeConnectionService = new ProbeConnectionService({
        getConfig: () => settings,
        getSuccessfulConnection: () => provider._connectedProbes.selection().get(),
        saveSuccessfulConnection: (value) =>
            value === undefined
                ? provider._connectedProbes.selection().clear()
                : provider._connectedProbes.selection().set(value)
    });
    const shown = () => messages.filter((message) => message.type === "connectedProbes").at(-1);
    const selectedId = () => shown().devices.find((device) => device.selected)?.id || "";
    await scenario("A same-family selection rechecks ownership after waiting for USB inventory", async () => {
        const connected = provider._connectedProbes;
        const originalScan = connected.inventoryService.scan;
        const coordinator = new ProbeCoordinator();
        provider._probeCoordinator = coordinator;
        provider._debugBridge = { hasAnySession: false };
        delete provider._assertConnectionEditable;
        let finishScan;
        connected.inventoryService.scan = () => new Promise((resolve) => (finishScan = resolve));
        const selecting = connected.select(second.id);
        const rtt = coordinator.acquire("rtt");
        try {
            finishScan({ inventory });
            await assert.rejects(selecting, { code: "PROBE_CONFIGURATION_BUSY" });
            assert.strictEqual(state.has(SELECTED_PROBE_KEY), false);
        } finally {
            rtt.release();
            connected.inventoryService.scan = originalScan;
            provider._assertConnectionEditable = () => {};
        }
    });

    await scenario("Probe aliases use reliable serials and global storage without another scan", async () => {
        const connected = provider._connectedProbes;
        const global = new Map();
        const storage = {
            get: (key, fallback) => global.get(key) ?? fallback,
            update: async (key, value) => (value === undefined ? global.delete(key) : global.set(key, value))
        };
        const duplicate = { ...first, id: second.id, serial: "00001234" };
        const windowsAlias = { ...anonymous, serial: "ATK_20190528", serialSource: "os-instance" };
        const otherFamily = dap("USB\\VID_C251&PID_F001\\1234", "1234");
        provider._context.globalState = storage;
        try {
            inventory = { available: true, devices: [first, duplicate, windowsAlias, otherFamily] };
            await connected.refresh();
            assert.deepStrictEqual(
                shown().devices.map((device) => device.canEditAlias),
                [false, false, false, true]
            );
            await assert.rejects(connected.editAlias(first.id), { i18nKey: "probe.aliasUnavailable" });
            await assert.rejects(connected.editAlias(windowsAlias.id), { i18nKey: "probe.aliasUnavailable" });
            inventory.devices = [first, otherFamily];
            await connected.refresh();
            const answer = (value) => {
                connected._vscode.window.showInputBox = async (options) => {
                    assert.strictEqual(options.validateInput("x".repeat(81)), "probe.aliasTooLong");
                    return value;
                };
            };
            answer("  Bench\t  A\n<img> ");
            const scans = connected.inventory().started;
            await connected.editAlias(first.id);
            assert.strictEqual(connected.inventory().started, scans);
            assert.deepStrictEqual(
                shown().devices.map((device) => device.alias),
                ["Bench A <img>", undefined]
            );
            assert.strictEqual(state.has(SELECTED_PROBE_KEY), false);
            const otherWindow = new connected.constructor(
                { ...provider, _context: { globalState: storage, workspaceState: new Map() } },
                { vscode: connected._vscode, listProbes: async () => inventory }
            );
            assert.strictEqual(otherWindow.view(inventory).devices[0].alias, "Bench A <img>");
            answer(undefined);
            await connected.editAlias(first.id);
            assert.strictEqual(global.size, 1);
            answer(" \n ");
            await connected.editAlias(first.id);
            assert.strictEqual(global.size, 0);
            assert.strictEqual(shown().devices[0].alias, undefined);
        } finally {
            inventory = { available: true, devices: [first, second, anonymous] };
            delete provider._context.globalState;
            delete connected._vscode.window.showInputBox;
        }
    });

    await scenario(
        "Probe-rs aliases follow the displayed catalog and reject stale or ambiguous identities",
        async () => {
            const connected = provider._connectedProbes;
            const aliases = new Map();
            const native = dap("probe-rs:c251:f001:1234", "1234");
            let generation = 1;
            let devices = [native];
            provider._context.globalState = {
                get: (key, fallback) => aliases.get(key) ?? fallback,
                update: async (key, value) => aliases.set(key, value)
            };
            provider._samplingConfiguration = {
                status: () => ({ backend: "probe-rs" }),
                currentGeneration: () => generation
            };
            provider._commandContext = () => ({ cwd: "" });
            provider._nativeSamplingService = { listProbes: async () => ({ available: true, devices }) };
            try {
                await connected.refresh();
                assert.strictEqual(shown().devices[0].canEditAlias, true);
                const scans = connected.inventory().started;
                connected._vscode.window.showInputBox = async () => "Native bench";
                await connected.editAlias(native.id);
                assert.strictEqual(shown().devices[0].alias, "Native bench");
                assert.strictEqual(connected.inventory().started, scans);

                connected._vscode.window.showInputBox = async () => {
                    generation++;
                    return "Stale label";
                };
                await assert.rejects(connected.editAlias(native.id), { i18nKey: "probe.aliasUnavailable" });
                assert.deepStrictEqual([...aliases.values()], ["Native bench"]);

                devices = [{ ...native, nativeAmbiguous: true }];
                await connected.refresh();
                assert.strictEqual(shown().devices[0].canEditAlias, false);
                assert.strictEqual(shown().devices[0].alias, undefined);
                await assert.rejects(connected.editAlias(native.id), { i18nKey: "probe.aliasUnavailable" });
            } finally {
                delete provider._context.globalState;
                delete provider._samplingConfiguration;
                delete provider._commandContext;
                delete provider._nativeSamplingService;
                delete connected._vscode.window.showInputBox;
            }
        }
    );

    // Several J-Links: nothing is chosen until the user picks one, which is remembered for the workspace.
    await provider._connectedProbes.refresh();
    assert.deepStrictEqual([shown().state, shown().debugger, selectedId()], ["ambiguous", "jlink.cfg", ""]);
    await provider._connectedProbes.select(second.id);
    assert.deepStrictEqual(state.get(SELECTED_PROBE_KEY), {
        version: 3,
        probe: "jlink.cfg",
        probeSerial: "5678",
        family: "jlink",
        deviceId: second.id,
        source: "user"
    });
    assert.strictEqual(state.get(LEGACY_SUCCESS_KEY), undefined);
    assert.deepStrictEqual([shown().state, shown().source, selectedId()], ["selected", "remembered", second.id]);
    assert.strictEqual(notices.length, 0, "a same-family pick keeps the interface script");

    await scenario("An Agent selects the exact connected probe through the shared sidebar selection", async () => {
        const connected = provider._connectedProbes;
        for (const params of [null, {}, { deviceId: "" }, { deviceId: first.id, probeSerial: "5678" }])
            await assert.rejects(connected.selectForAgent(params), { code: "PROBE_SELECTION_INVALID" });
        await assert.rejects(connected.selectForAgent({ deviceId: "missing" }), { code: "PROBE_SELECTED_NOT_FOUND" });
        assert.strictEqual(selectedId(), second.id);
        assert.deepStrictEqual(await connected.selectForAgent({ deviceId: first.id }), {
            deviceId: first.id,
            probe: "jlink.cfg",
            state: "selected"
        });
        assert.strictEqual(state.get(SELECTED_PROBE_KEY).probeSerial, first.serial);
        assert.strictEqual(selectedId(), first.id);
    });

    // A device of another family switches the interface script to that family's default.
    await provider._connectedProbes.select(anonymous.id);
    assert.strictEqual(state.get("mcu.debugger"), "cmsis-dap.cfg");
    assert.strictEqual(state.get(SELECTED_PROBE_KEY), undefined, "a lone serial-less probe is chosen as unique");
    assert.deepStrictEqual(notices, [], "the card announced the script switch, so nothing pops up");
    assert.deepStrictEqual([shown().source, selectedId()], ["unique-device", anonymous.id]);
    await provider._connectedProbes.select(first.id);
    assert.strictEqual(state.get("mcu.debugger"), "jlink.cfg");
    assert.strictEqual(state.get(SELECTED_PROBE_KEY).probeSerial, "1234");
    assert.strictEqual(selectedId(), first.id);

    // Automatic forgets the saved device; with two J-Links the user has to pick again.
    await provider._connectedProbes.select("");
    assert.strictEqual(state.get(SELECTED_PROBE_KEY), undefined);
    assert.strictEqual(state.get(LEGACY_SUCCESS_KEY), undefined);
    assert.strictEqual(shown().state, "ambiguous");
    // An operation that cannot choose between them opens this list in the sidebar instead of prompting.
    let shownView = 0;
    provider._webviewView.show = (preserveFocus) => {
        assert.strictEqual(preserveFocus, true, "the editor keeps focus");
        shownView++;
    };
    provider._connectedProbes.reveal();
    assert.strictEqual(shownView, 1);
    assert(messages.some((message) => message.type === "revealConnectedProbes"));
    delete provider._webviewView.show;

    // A pick made under another interface script is not used: that script runs in automatic mode.
    await provider._connectedProbes.select(second.id);
    const service = provider._probeConnectionService;
    assert.strictEqual(service.isAutomatic({ probeSerial: "", debugger: "stlink.cfg" }), true);
    assert.strictEqual(service.isAutomatic({ probeSerial: "", debugger: "jlink.cfg" }), false);
    await provider._connectedProbes.select("");

    // Automatic mode with a recorded chip shows the J-Link it last found that chip on, and every probe's chip.
    const f407 = { cpuid: "410FC241", idcode: "10076413", uid: "002900124131381253534C32" };
    const h750 = { cpuid: "411FC271", idcode: "20036450", uid: "0050002B3133510232363235" };
    state.set("mcu.mcuCore", "stm32f4x.cfg");
    await provider._probeConnectionService.saveTarget("jlink.cfg", "stm32f4x.cfg", f407);
    provider._probeConnectionService.rememberTargetReading(first, h750);
    provider._probeConnectionService.rememberTargetReading(second, f407);
    await provider._connectedProbes.refresh();
    assert.deepStrictEqual([shown().state, shown().source, selectedId()], ["selected", "target-chip", second.id]);
    assert.strictEqual(shown().autoTarget, "STM32F4x · Cortex-M4 · UID …53534C32");
    assert.strictEqual(
        shown().devices.find((device) => device.id === first.id).targetLabel,
        "STM32H7x · Cortex-M7 · UID …32363235"
    );
    // A check that found another chip is shown until the user accepts it or the recorded chip returns.
    const check = {
        checkId: "check-1",
        probe: "jlink.cfg",
        target: "stm32f4x.cfg",
        deviceId: second.id,
        expected: f407
    };
    provider._probeConnectionService.issuedChecks.set(check.checkId, check);
    reportTargetMismatch(targetMismatchError(check, h750, "uid"));
    await provider._connectedProbes.refresh();
    assert.deepStrictEqual(shown().targetMismatch, {
        expected: "STM32F4x · Cortex-M4 · UID …53534C32",
        actual: "STM32H7x · Cortex-M7 · UID …32363235"
    });
    assert.strictEqual(selectedId(), "", "the stale reading of that probe is dropped");
    assert(await provider._probeConnectionService.acceptTargetMismatch());
    await provider._connectedProbes.refresh();
    assert.deepStrictEqual(state.get(SELECTED_PROBE_KEY).chip, h750);
    assert.strictEqual(shown().targetMismatch, null);
    assert.strictEqual(shown().autoTarget, "STM32H7x · Cortex-M7 · UID …32363235");
    // Picking a serial-less probe has nothing to remember and keeps the chip recorded in automatic mode.
    const recorded = state.get(SELECTED_PROBE_KEY);
    await provider._connectedProbes.select(anonymous.id);
    assert.strictEqual(state.get("mcu.debugger"), "cmsis-dap.cfg");
    assert.deepStrictEqual(state.get(SELECTED_PROBE_KEY), recorded);
    state.set("mcu.debugger", "jlink.cfg");
    await provider._connectedProbes.refresh();
    assert.strictEqual(shown().autoTarget, "STM32H7x · Cortex-M7 · UID …32363235");
    // Choosing automatic again forgets the recorded chip.
    await provider._connectedProbes.select("");
    assert.strictEqual(shown().autoTarget, "");

    // A failed selection write restores the interface script it changed.
    await provider._connectedProbes.select(first.id);
    failWrite = true;
    await assert.rejects(provider._connectedProbes.select(anonymous.id), /read-only/);
    assert.strictEqual(state.get("mcu.debugger"), "jlink.cfg");
    failWrite = false;
    await provider._connectedProbes.select("");

    // Devices that cannot be chosen, and a list locked by a custom script.
    await assert.rejects(provider._connectedProbes.select(7), { code: "PROBE_SELECTION_INVALID" });
    await assert.rejects(provider._connectedProbes.select("USB\\VID_1366&PID_0101\\gone"), {
        code: "PROBE_SELECTED_NOT_FOUND",
        i18nKey: "probe.selectionGone"
    });
    inventory = { available: true, devices: [first, anonymous, dap("USB\\VID_C251&PID_F001\\1&B")] };
    await assert.rejects(provider._connectedProbes.select(anonymous.id), {
        code: "PROBE_SELECTION_REQUIRED",
        i18nKey: "probe.noTrustedSerial"
    });
    state.set("mcu.debugger", "board.cfg");
    await assert.rejects(provider._connectedProbes.select(first.id), {
        code: "PROBE_SELECTION_LOCKED",
        i18nKey: "probe.scriptDecides"
    });
    assert.strictEqual(state.get("mcu.debugger"), "board.cfg", "a custom script is never replaced");
    state.set("mcu.debugger", "jlink.cfg");
    settings.probeSerial = "5678";
    await scenario("Obsolete probeSerial settings cannot lock or override sidebar selection", async () => {
        await provider._connectedProbes.select(first.id);
        assert.deepStrictEqual([shown().source, selectedId()], ["remembered", first.id]);
        assert.strictEqual(state.get(SELECTED_PROBE_KEY).probeSerial, "1234");
    });
    settings.probeSerial = "";

    // No interface script yet: picking a device chooses its family's script.
    state.delete("mcu.debugger");
    await provider._connectedProbes.refresh();
    assert.strictEqual(shown().state, "unconfigured");
    await provider._connectedProbes.select(first.id);
    assert.strictEqual(state.get("mcu.debugger"), "jlink.cfg");
    assert.strictEqual(selectedId(), first.id);
    assert.strictEqual(await provider._connectedProbes.selectedDeviceId(), first.id, "probe.list marks this device");

    // A probe of another family changes Select debugger in place once the page is rendered: a render would reload
    // and flash the sidebar. The page then counts as rendered with the new script.
    const earlierInventory = inventory;
    inventory = { available: true, devices: [first, second, anonymous] };
    const renders = new WeakMap([[provider._webviewView.webview, { html: "jlink.cfg", done: true }]]);
    let rendered = 0;
    Object.assign(provider, {
        _webviewRenders: renders,
        getModernWebviewContent: () => state.get("mcu.debugger"),
        updateView: async () => rendered++
    });
    await provider._connectedProbes.select(anonymous.id);
    assert.strictEqual(rendered, 0);
    assert.deepStrictEqual(messages.filter((message) => message.type === "debuggerConfig").at(-1), {
        type: "debuggerConfig",
        debugger: "cmsis-dap.cfg"
    });
    assert.deepStrictEqual(renders.get(provider._webviewView.webview), { html: "cmsis-dap.cfg", done: true });
    // A page still loading is rendered as usual.
    renders.set(provider._webviewView.webview, { html: "cmsis-dap.cfg" });
    await provider._connectedProbes.select(first.id);
    assert.strictEqual(rendered, 1);
    delete provider._webviewRenders;
    provider.updateView = async () => {};

    // Refresh reads the chip on every probe it can open, each with its own interface script, all at once.
    const requests = [];
    let readers = 0;
    let peak = 0;
    const chips = { 1234: h750, "": f407 };
    provider._probeConnectionService.identifyTarget = async (request) => {
        requests.push([request.probe, request.probeSerial, request.target, request.executable, request.cwd]);
        peak = Math.max(peak, ++readers);
        await new Promise((resolve) => setImmediate(resolve));
        readers--;
        assert.strictEqual(provider._probeCoordinator.isActive("targetScan"), true, "reads hold the probes");
        if (!(request.probeSerial in chips)) throw new Error("unable to open CMSIS-DAP/J-Link device");
        return chips[request.probeSerial];
    };
    Object.assign(provider, {
        _probeCoordinator: new ProbeCoordinator(),
        _resolveOpenOcdPath: async () => "openocd",
        _commandContext: () => ({ cwd: "/work" })
    });
    provider._probeConnectionService.rememberTargetReading(second, f407);
    assert.strictEqual(await provider._connectedProbes.readTargets("user"), true);
    assert.deepStrictEqual(requests, [
        ["jlink.cfg", "1234", "stm32f4x.cfg", "openocd", "/work"],
        ["jlink.cfg", "5678", "stm32f4x.cfg", "openocd", "/work"],
        ["cmsis-dap.cfg", "", "stm32f4x.cfg", "openocd", "/work"]
    ]);
    assert.strictEqual(peak, 3);
    assert.strictEqual(provider._probeCoordinator.anyActive(), false);
    await provider._connectedProbes.refresh();
    const labels = () => Object.fromEntries(shown().devices.map((device) => [device.id, device.targetLabel || ""]));
    const cores = () => shown().devices.map((device) => device.targetCore || "");
    assert.deepStrictEqual(
        labels(),
        {
            [first.id]: "STM32H7x · Cortex-M7 · UID …32363235",
            [second.id]: "",
            [anonymous.id]: "STM32F4x · Cortex-M4 · UID …53534C32"
        },
        "a probe another program holds keeps no chip"
    );
    // While an operation holds the probe in use, nothing is read and that probe shows no chip.
    const lease = provider._probeCoordinator.acquire("liveWatch");
    requests.length = 0;
    assert.strictEqual(await provider._connectedProbes.readTargets("user"), false);
    assert.deepStrictEqual(requests, []);
    await provider._connectedProbes.refresh();
    assert.strictEqual(labels()[first.id], "");
    assert.deepStrictEqual(cores(), ["", "", "Cortex-M4"], "the card shows only the core");
    assert.strictEqual(labels()[anonymous.id], "STM32F4x · Cortex-M4 · UID …53534C32");
    lease.release();
    await provider._connectedProbes.refresh();
    assert.strictEqual(labels()[first.id], "STM32H7x · Cortex-M7 · UID …32363235");
    assert.deepStrictEqual(cores(), ["Cortex-M7", "", "Cortex-M4"]);
    // Nothing to read with: no target configuration, or no OpenOCD.
    state.delete("mcu.mcuCore");
    assert.strictEqual(await provider._connectedProbes.readTargets("user"), false);
    state.set("mcu.mcuCore", "stm32f4x.cfg");
    provider._resolveOpenOcdPath = async () => "";
    assert.strictEqual(await provider._connectedProbes.readTargets("user"), false);
    assert.deepStrictEqual(requests, []);
    // An obsolete setting cannot hide the other probes from target discovery.
    provider._resolveOpenOcdPath = async () => "openocd";
    settings.probeSerial = "5678";
    assert.strictEqual(await provider._connectedProbes.readTargets("user"), true);
    assert.deepStrictEqual(
        requests.map((request) => request[1]),
        ["1234", "5678", ""]
    );
    settings.probeSerial = "";

    await scenario("passive probe refresh only enumerates until the user requests a target scan", async () => {
        await provider._connectedProbes.select("");
        await provider._probeConnectionService.saveTarget("jlink.cfg", "stm32f4x.cfg", f407);
        provider._probeConnectionService.targetReadings.clear();
        chips[5678] = f407;
        requests.length = 0;
        await provider._connectedProbes.refresh();
        await provider._connectedProbes.refresh();
        assert.deepStrictEqual([shown().state, requests], ["ambiguous", []]);
        assert.strictEqual(await provider._connectedProbes.readTargets(), false);
        assert.deepStrictEqual(requests, []);
        assert.strictEqual(await provider._connectedProbes.readTargets("user"), true);
        await provider._connectedProbes.refresh();
        assert.deepStrictEqual([shown().state, shown().source, selectedId()], ["selected", "target-chip", second.id]);
        assert.strictEqual(requests.length, 3);
    });
    await scenario("MCP target discovery checks availability and scans only the requested probe", async () => {
        const scan = createAgentRoutes(provider)["probe.scan.targets"];
        requests.length = 0;
        const lease = provider._probeCoordinator.acquire("liveWatch");
        try {
            assert.strictEqual((await scan({ deviceId: first.id })).reason, "PROBE_BUSY");
            assert.deepStrictEqual(requests, []);
        } finally {
            lease.release();
        }
        const before = new Map(state);
        const reading = await scan({ deviceId: first.id });
        assert.strictEqual(reading.state, "complete");
        assert.strictEqual(reading.devices.length, 1);
        assert.strictEqual(reading.devices[0].deviceId, first.id);
        assert.strictEqual(reading.devices[0].targetCore, "Cortex-M7");
        assert.deepStrictEqual(
            requests.map((request) => request[1]),
            ["1234"]
        );
        assert.strictEqual(provider._probeCoordinator.anyActive(), false);
        assert.deepStrictEqual(state, before);
        assert.strictEqual((await scan({ deviceId: "unknown-probe" })).reason, "NO_ELIGIBLE_PROBES");
        assert.strictEqual(
            (await scan({ deviceId: second.id }, { aborted: true })).reason,
            "PROBE_TARGET_SCAN_CANCELLED"
        );
        assert.strictEqual(requests.length, 1);
        await assert.rejects(scan({ deviceId: "" }), { code: "PROBE_SELECTION_INVALID" });
    });
    await scenario("selecting and clearing a physical probe discards the previous adaptive clock", async () => {
        const sampling = provider._sampling;
        const configs = [];
        provider._livePanels = new Map([[1, { post: (message) => configs.push(message) }]]);
        const rememberClock = () =>
            sampling.captureAdaptiveSpeed({ adaptiveSpeed: { state: "tuned", effectiveKhz: 12000 } });
        rememberClock();
        await provider._connectedProbes.select(anonymous.id);
        assert.strictEqual(sampling.lastAdaptiveSpeedKhz, null);
        assert.strictEqual(configs.at(-1).adaptiveEffectiveKhz, null);
        rememberClock();
        await provider._connectedProbes.select("");
        assert.strictEqual(sampling.lastAdaptiveSpeedKhz, null);
        assert.strictEqual(configs.at(-1).adaptiveEffectiveKhz, null);
    });
    delete provider._probeConnectionService.identifyTarget;
    assert.strictEqual(
        await provider._connectedProbes.readTargets("user"),
        false,
        "only the extension host reads chips"
    );
    inventory = earlierInventory;

    // The sidebar's list of probes is part of the webview message protocol.
    const posted = [];
    let dispatch;
    const view = {
        visible: true,
        webview: {
            postMessage: (message) => posted.push(message),
            onDidReceiveMessage: (callback) => {
                dispatch = callback;
                return { dispose() {} };
            }
        },
        onDidChangeVisibility: () => ({ dispose() {} }),
        onDidDispose() {}
    };
    Object.assign(provider, {
        _renderWebview: async () => {},
        getModernWebviewContent: () => "",
        _openOcdStatusService: { status: {} }
    });
    // A complete configuration skips workspace auto-detection.
    state.set("mcu.elfPath", "firmware.elf");
    state.set("mcu.mcuCore", "stm32f4x.cfg");
    provider._shutdownPromise = Promise.resolve();
    provider.resolveWebviewView(view);
    await dispatch({ type: "selectConnectedProbe", deviceId: "" });
    assert.strictEqual(state.get(SELECTED_PROBE_KEY), undefined);
    await dispatch({ type: "selectConnectedProbe", deviceId: "USB\\missing" });
    assert.strictEqual(posted.find((message) => message.type === "commandError").error, "probe.selectionGone");
    const scans = provider._connectedProbes.inventoryService.started;
    await dispatch({ type: "refreshConnectedProbes" });
    assert.strictEqual(provider._connectedProbes.inventoryService.started, scans + 1);

    await scenario("probe-rs probe selection ignores stale custom OpenOCD interface scripts", async () => {
        const connected = provider._connectedProbes;
        const prevConfig = provider._samplingConfiguration;
        const prevNative = provider._nativeSamplingService;
        const prevDebugger = state.get("mcu.debugger");
        const prevSelected = state.get(SELECTED_PROBE_KEY);
        const nativeProbe = {
            id: "probe-rs:0483:3748:ST-99",
            family: "stlink",
            name: "ST-LINK/V2",
            serial: "ST-99",
            descriptorSerial: "ST-99",
            vid: "0483",
            pid: "3748"
        };
        provider._samplingConfiguration = {
            status: () => ({ backend: "probe-rs" }),
            currentGeneration: () => 1,
            assertGeneration: () => {}
        };
        provider._nativeSamplingService = {
            listProbes: async () => ({ available: true, devices: [nativeProbe] })
        };
        state.set("mcu.debugger", "board/custom_openocd.cfg");
        state.delete(SELECTED_PROBE_KEY);
        try {
            const described = connected.view({ available: true, devices: [nativeProbe] });
            assert.notStrictEqual(described.state, "script");
            assert.strictEqual(described.debugger, "board/custom_openocd.cfg");
            const picked = await connected.selectForAgent({ deviceId: nativeProbe.id });
            assert.strictEqual(picked.deviceId, nativeProbe.id);
            assert.strictEqual(picked.state, "selected");
            assert.strictEqual(state.get("mcu.debugger"), "stlink.cfg");
        } finally {
            provider._samplingConfiguration = prevConfig;
            provider._nativeSamplingService = prevNative;
            if (prevDebugger === undefined) state.delete("mcu.debugger");
            else state.set("mcu.debugger", prevDebugger);
            if (prevSelected === undefined) state.delete(SELECTED_PROBE_KEY);
            else state.set(SELECTED_PROBE_KEY, prevSelected);
        }
    });

    await scenario(
        "Active ProbeCoordinator leases block probe selection and selectForAgent survives monitor race",
        async () => {
            const connected = provider._connectedProbes;
            const coordinator = new ProbeCoordinator();
            provider._probeCoordinator = coordinator;
            provider._debugBridge = { hasAnySession: false };
            delete provider._assertConnectionEditable;
            for (const op of ["download", "liveStart", "debugStart", "chipInfo", "agentRead"]) {
                const lease = coordinator.acquire(op);
                try {
                    await assert.rejects(connected.select(first.id), { code: "PROBE_CONFIGURATION_BUSY" });
                } finally {
                    lease.release();
                }
            }
            provider._assertConnectionEditable = () => {};
            const origRefresh = connected.refresh.bind(connected);
            connected.refresh = async () => null;
            try {
                const picked = await connected.selectForAgent({ deviceId: first.id });
                assert.strictEqual(picked.deviceId, first.id);
                assert.strictEqual(picked.state, "selected");
            } finally {
                connected.refresh = origRefresh;
            }
        }
    );
    console.log("Connected probe selection tests passed");
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
