"use strict";

const assert = require("assert");
const net = require("net");
const {
    FRAME,
    KittyLinkConnection,
    encodeFrame,
    nextEmptySlot,
    parseGatewayAddress,
    KittyLinkService
} = require("../src/services/kittyLinkService");
const { buildOpenOcdConfigArgs, isVerifiedBridgedTcp } = require("../src/hardware/openocdLaunch");
const { ProbeConnectionService } = require("../src/services/probeConnectionService");
const { getModernWebviewContent } = require("../src/modernView");
const { render } = require("./helpers/render-webview");
const { diagnoseOpenOcdFailure } = require("../src/hardware/openocdDiagnostics");
const { ConnectedProbes } = require("../src/services/connectedProbes");
const { readChipInfo, controlTarget } = require("../src/chipInfo");
const { readFaultInfo } = require("../src/faultInfo");
const { createOpenOcdDiscoveryFacet } = require("../src/backends/openocd");
const { prepareOpenOcdDeploymentIdentity } = require("../src/backends/openocd/deployment");
const { assertDeploymentIdentity } = require("../src/services/flashService");
const { CACHE_KEYS } = require("../src/cacheKeys");
const {
    CmsisDapTcpBridge,
    encodeTcpDapPacket,
    TCP_REQ_TYPE,
    TCP_RSP_TYPE,
    TCP_SIGNATURE
} = require("../src/hardware/cmsisDapTcpBridge");
const {
    BufferQueue,
    KittyLinkUartSession,
    encodeConfigRequest,
    encodeExchangeRequest,
    normalizeUartConfig,
    parseExchangeReply
} = require("../src/services/kittyLinkUartService");

function readFrames(state) {
    const frames = [];
    while (state.buffer.length >= 9) {
        if (state.buffer.subarray(0, 4).toString("ascii") !== "KLY1") throw new Error("bad signature");
        const type = state.buffer[4];
        const length = state.buffer.readUInt32LE(5);
        if (state.buffer.length < 9 + length) break;
        frames.push({ type, payload: state.buffer.subarray(9, 9 + length) });
        state.buffer = state.buffer.subarray(9 + length);
    }
    return frames;
}

async function withFakeGateway(run, options = {}) {
    const sockets = new Set();
    const metrics = options.metrics || {};
    metrics.helloRequests ||= [];
    metrics.slotsQueries = 0;
    metrics.pingQueries = 0;
    metrics.leaseRequests ||= [];
    metrics.dapRequests = 0;
    metrics.maxDapInFlight = 0;
    const listedSlots = options.slots || [{ slot: 2, valid: true, online: true, alias: "motor", busy: false }];
    const helloSlots = options.helloSlots || [];
    const server = net.createServer((socket) => {
        sockets.add(socket);
        const state = { buffer: Buffer.alloc(0), heldDap: [], dapInFlight: 0 };
        const flushHeldDap = () => {
            for (const held of state.heldDap.splice(0)) {
                socket.write(encodeFrame(held.responseType, held.payload));
            }
            state.dapInFlight = 0;
        };
        socket.on("data", (chunk) => {
            state.buffer = Buffer.concat([state.buffer, chunk]);
            for (const frame of readFrames(state)) {
                let responseType;
                let payload;
                if (frame.type === FRAME.HELLO) {
                    const request = JSON.parse(frame.payload.toString("utf8"));
                    metrics.helloRequests.push(request);
                    responseType = FRAME.HELLO_RESPONSE;
                    const accepted = !options.pairingCode || request.pairing_code === options.pairingCode;
                    payload = Buffer.from(
                        JSON.stringify(
                            accepted
                                ? {
                                      ok: true,
                                      token: "issued-token",
                                      client_id: 7,
                                      slots: helloSlots
                                  }
                                : { ok: false, error: "pairing code required", slots: [] }
                        )
                    );
                } else if (frame.type === FRAME.LEASE) {
                    const request = JSON.parse(frame.payload.toString("utf8"));
                    metrics.leaseRequests.push(request);
                    responseType = FRAME.LEASE_RESPONSE;
                    const response = options.leaseResponses?.shift() || { ok: true, slot: request.slot };
                    payload = Buffer.from(JSON.stringify(response));
                } else if (frame.type === FRAME.RELEASE) {
                    responseType = FRAME.RELEASE_RESPONSE;
                    payload = Buffer.from(JSON.stringify({ ok: true, slot: JSON.parse(frame.payload).slot }));
                } else if (frame.type === FRAME.SLOTS) {
                    metrics.slotsQueries += 1;
                    responseType = FRAME.SLOTS_RESPONSE;
                    payload = Buffer.from(
                        JSON.stringify({
                            ok: true,
                            slots: listedSlots
                        })
                    );
                } else if (frame.type === FRAME.MANAGE) {
                    responseType = FRAME.MANAGE_RESPONSE;
                    payload = Buffer.from(JSON.stringify({ ok: true }));
                } else if (frame.type === FRAME.DAP) {
                    responseType = FRAME.DAP_RESPONSE;
                    const dap = frame.payload.subarray(1);
                    payload =
                        dap.length === 2 && dap[0] === 0x00 && dap[1] === 0xff
                            ? Buffer.from([0, 0, 2, 0, 4])
                            : Buffer.concat([Buffer.from([0]), dap]);
                    metrics.dapRequests += 1;
                    if (options.dapBatchWindow) {
                        state.heldDap.push({ responseType, payload });
                        state.dapInFlight = state.heldDap.length;
                        metrics.maxDapInFlight = Math.max(metrics.maxDapInFlight, state.dapInFlight);
                        if (state.heldDap.length >= options.dapBatchWindow) flushHeldDap();
                        continue;
                    }
                } else if (frame.type === FRAME.PING) {
                    metrics.pingQueries += 1;
                    responseType = FRAME.PING_RESPONSE;
                    payload = Buffer.from(JSON.stringify({ ok: true, version: 1 }));
                } else if (frame.type === FRAME.UART) {
                    responseType = FRAME.UART_RESPONSE;
                    payload = Buffer.concat([Buffer.from([0, 0, 0, 0x88, 0x02, 0, 0, 2, 0, 0x4f, 0x4b])]);
                } else {
                    socket.destroy();
                    return;
                }
                socket.write(encodeFrame(responseType, payload));
            }
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        await run(server.address().port);
    } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
    }
    return metrics;
}

function sendBridgeDap(socket, request) {
    return new Promise((resolve, reject) => {
        if (socket.destroyed) {
            reject(new Error("CMSIS-DAP TCP bridge socket is already closed"));
            return;
        }
        socket.on("error", () => {});
        let rx = Buffer.alloc(0);
        let settled = false;
        const onData = (chunk) => {
            rx = Buffer.concat([rx, chunk]);
            if (rx.length < 8) return;
            const length = rx.readUInt16LE(4);
            if (rx.length < 8 + length) return;
            settled = true;
            socket.off("data", onData);
            socket.off("close", onClose);
            resolve({
                signature: rx.readUInt32LE(0),
                type: rx[6],
                payload: rx.subarray(8, 8 + length)
            });
        };
        const onError = (error) => {
            settled = true;
            socket.off("data", onData);
            socket.off("close", onClose);
            reject(error);
        };
        const onClose = () => {
            if (settled) return;
            socket.off("data", onData);
            reject(new Error("CMSIS-DAP TCP bridge closed before replying"));
        };
        socket.on("data", onData);
        socket.once("error", onError);
        socket.once("close", onClose);
        socket.write(encodeTcpDapPacket(request, TCP_REQ_TYPE));
    });
}

function sendBridgeDapBatch(socket, requests) {
    return new Promise((resolve, reject) => {
        const expected = requests.length;
        const replies = [];
        let rx = Buffer.alloc(0);
        const cleanup = () => {
            socket.off("data", onData);
            socket.off("error", onError);
            socket.off("close", onClose);
        };
        const onData = (chunk) => {
            rx = Buffer.concat([rx, chunk]);
            while (rx.length >= 8) {
                const length = rx.readUInt16LE(4);
                if (rx.length < 8 + length) return;
                replies.push({
                    signature: rx.readUInt32LE(0),
                    type: rx[6],
                    payload: rx.subarray(8, 8 + length)
                });
                rx = rx.subarray(8 + length);
                if (replies.length === expected) {
                    cleanup();
                    resolve(replies);
                    return;
                }
            }
        };
        const onError = (error) => {
            cleanup();
            reject(error);
        };
        const onClose = () => {
            cleanup();
            reject(new Error("CMSIS-DAP TCP bridge closed before replying"));
        };
        socket.on("data", onData);
        socket.once("error", onError);
        socket.once("close", onClose);
        socket.write(Buffer.concat(requests.map((request) => encodeTcpDapPacket(request, TCP_REQ_TYPE))));
    });
}

async function main() {
    assert.deepStrictEqual(parseGatewayAddress("192.168.1.20:9123"), { host: "192.168.1.20", port: 9123 });
    assert.deepStrictEqual(parseGatewayAddress("gateway.local"), { host: "gateway.local", port: 8765 });
    assert.throws(() => parseGatewayAddress("bad:99999"));
    assert.throws(() => parseGatewayAddress("0.0.0.0:8765"), /局域网 IP/);
    assert.deepStrictEqual(parseGatewayAddress("0.0.0.0:8765", { allowWildcard: true }), {
        host: "0.0.0.0",
        port: 8765
    });
    assert.strictEqual(nextEmptySlot([]), 0);
    assert.strictEqual(
        nextEmptySlot([
            { slot: 0, valid: true },
            { slot: 1, valid: false }
        ]),
        1
    );
    assert.strictEqual(nextEmptySlot(Array.from({ length: 8 }, (_, slot) => ({ slot, valid: true }))), null);

    await withFakeGateway(async (port) => {
        const connection = await KittyLinkConnection.connect("127.0.0.1", port);
        const hello = await connection.hello({ pairingCode: "123456" });
        assert.strictEqual(hello.token, "issued-token");
        assert.strictEqual((await connection.slots())[0].alias, "motor");
        assert.strictEqual((await connection.lease(2)).ok, true);
        assert.strictEqual((await connection.manage({ action: "alias", slot: 2, alias: "motor" })).ok, true);
        assert.deepStrictEqual([...(await connection.dap(2, Buffer.from([0x05, 0xaa, 0x55])))], [0x05, 0xaa, 0x55]);
        assert.deepStrictEqual([...(await connection.dap(2, Buffer.from([0x00, 0xff])))], [0, 2, 0xfb, 0x03]);
        const uart = await connection.uart(2, Buffer.from([0x88, 0x00]));
        assert.strictEqual(uart.status, "ok");
        assert.strictEqual(uart.body[0], 0x88);
        assert.strictEqual(uart.body.readUInt16LE(4), 2);
        assert.strictEqual((await connection.ping()).version, 1);
        assert.strictEqual((await connection.release(2)).ok, true);
        connection.close();
    });

    {
        const metrics = {};
        await withFakeGateway(
            async (port) => {
                const connection = await KittyLinkConnection.connect("127.0.0.1", port);
                await connection.hello({ pairingCode: "123456" });
                await connection.lease(2);
                const replies = await Promise.all(
                    [1, 2, 3, 4].map((marker) => connection.dap(2, Buffer.from([0x05, marker])))
                );
                assert.deepStrictEqual(
                    replies.map((reply) => reply[1]),
                    [1, 2, 3, 4]
                );
                await connection.release(2);
                connection.close();
            },
            { metrics, dapBatchWindow: 4 }
        );
        assert.strictEqual(metrics.dapRequests, 4);
        assert.strictEqual(metrics.maxDapInFlight, 4);
    }

    {
        const metrics = {};
        await withFakeGateway(
            async (port) => {
                const connection = await KittyLinkConnection.connect("127.0.0.1", port);
                await connection.hello({ pairingCode: "123456" });
                const queued = await connection.lease(3, { wait: true });
                assert.strictEqual(queued.ok, true);
                assert.strictEqual(queued.waiting, true);
                assert.strictEqual(queued.queue_position, 2);
                const granted = await connection.lease(3, { wait: true });
                assert.strictEqual(granted.ok, true);
                assert.strictEqual(granted.waiting, false);
                assert.strictEqual((await connection.release(3)).ok, true);
                connection.close();
            },
            {
                metrics,
                leaseResponses: [
                    { ok: true, slot: 3, waiting: true, queue_position: 2 },
                    { ok: true, slot: 3, waiting: false }
                ]
            }
        );
        assert.deepStrictEqual(metrics.leaseRequests, [
            { slot: 3, wait: true },
            { slot: 3, wait: true }
        ]);
    }

    {
        const actions = [];
        let slotQueries = 0;
        const notices = [];
        const connection = {
            async slots() {
                slotQueries += 1;
                if (slotQueries === 1) return [];
                return [{ slot: 0, valid: true, online: true, alias: "", rssi: -31, busy: false }];
            },
            async manage(request) {
                actions.push(request);
                return { ok: true };
            },
            close() {}
        };
        const service = Object.create(KittyLinkService.prototype);
        service.output = { appendLine() {} };
        service._connectLocalAdmin = async () => ({ connection });
        service.vscode = {
            window: {
                async showQuickPick(items) {
                    return items.find((item) => item.label.startsWith("A ·"));
                },
                showInformationMessage(message) {
                    notices.push(message);
                },
                showWarningMessage() {
                    throw new Error("unexpected overwrite confirmation");
                }
            }
        };
        const paired = await service.addReceiverInteractive();
        assert.strictEqual(paired.slot, 0);
        assert.strictEqual(paired.alias, "A");
        assert.deepStrictEqual(actions, [
            { action: "pair", slot: 0, alias: "" },
            { action: "alias", slot: 0, alias: "A" }
        ]);
        assert.ok(notices.some((message) => message.includes("短按目标接收端 K-B")));
        assert.ok(notices.some((message) => message.includes("接收端已添加到槽位 0")));
    }

    {
        const actions = [];
        const connection = {
            async slots() {
                return [{ slot: 1, valid: true, online: true, alias: "B", rssi: -35, busy: false }];
            },
            async manage(request) {
                actions.push(request);
                return { ok: true };
            },
            close() {}
        };
        const service = Object.create(KittyLinkService.prototype);
        service._connectLocalAdmin = async () => ({ connection });
        service.vscode = {
            window: {
                async showQuickPick(items) {
                    return items[0];
                },
                async showInputBox() {
                    return "电机板";
                },
                showInformationMessage() {}
            }
        };
        assert.strictEqual(await service.renameReceiverInteractive(), "电机板");
        assert.deepStrictEqual(actions, [{ action: "alias", slot: 1, alias: "电机板" }]);
    }

    {
        const actions = [];
        const connection = {
            async slots() {
                return [{ slot: 1, valid: true, online: false, alias: "B", rssi: -35, busy: false }];
            },
            async manage(request) {
                actions.push(request);
                return { ok: true };
            },
            close() {}
        };
        const service = Object.create(KittyLinkService.prototype);
        service._connectLocalAdmin = async () => ({ connection });
        service.vscode = {
            window: {
                async showQuickPick(items) {
                    return items[0];
                },
                async showWarningMessage(_message, _options, action) {
                    return action;
                },
                showInformationMessage() {}
            }
        };
        assert.strictEqual(await service.clearReceiverInteractive(), 1);
        assert.deepStrictEqual(actions, [{ action: "clear", slot: 1, alias: "" }]);
    }

    {
        const saved = Object.create(null);
        const service = Object.create(KittyLinkService.prototype);
        service.context = {
            workspaceState: {
                get: (key, fallback) => saved[key] ?? fallback,
                update: async (key, value) => {
                    saved[key] = value;
                }
            }
        };
        service.vscode = { window: { showInformationMessage() {} } };
        service.slots = [];
        assert.strictEqual(await service.setFixedPairingCode("123456"), "123456");
        assert.strictEqual(service.status().fixedPairingCode, "123456");
        await assert.rejects(() => service.setFixedPairingCode("12ab"), /六位数字/);
        assert.strictEqual(await service.setFixedPairingCode(""), "");
    }

    {
        const service = Object.create(KittyLinkService.prototype);
        service.context = {
            workspaceState: {
                get: (key) =>
                    key === "emberprobe.kittyLink.virtualCom" ? { clientPort: "com17", bridgePort: "COM18" } : undefined
            }
        };
        service.connection = {};
        service.slot = 2;
        service.address = "192.168.10.49:8765";
        service.uartSupported = true;
        service._com0comDriverInstalled = () => true;
        service._uartSession = null;
        const status = service.uartStatusSnapshot();
        assert.deepStrictEqual(status.virtualComPair, { clientPort: "COM17", bridgePort: "COM18" });
        assert.strictEqual(status.externalComPort, "COM17");
        assert.strictEqual(status.internalBridgePort, "COM18");
    }

    {
        const view = render(getModernWebviewContent({}, "zh"));
        try {
            view.assertHealthy();
            const probe = view.document.getElementById("probeConfig");
            const mcu = view.document.getElementById("mcuConfigSection");
            const kitty = view.document.getElementById("kittyLinkSection");
            assert.ok(probe && kitty);
            assert.strictEqual(probe.parentElement, mcu.parentElement);
            assert.strictEqual(probe.nextElementSibling, kitty);
            assert.strictEqual(view.document.getElementById("kittyLinkCopyCom").disabled, true);
            const addReceiver = view.document.querySelector(
                '#kittyLinkSection [data-command="emberprobe.kittyLink.addReceiver"]'
            );
            assert.ok(addReceiver);
            assert.strictEqual(view.document.getElementById("kittyLinkConnectAll").disabled, true);
            addReceiver.click();
            assert.ok(view.messages.some((message) => message.cmd === "emberprobe.kittyLink.addReceiver"));
            view.document.getElementById("kittyLinkLoginGateway").click();
            assert.ok(view.messages.some((message) => message.type === "kittyLinkLoginGateway"));
            view.document.getElementById("kittyLinkConnect").click();
            assert.ok(view.messages.some((message) => message.type === "kittyLinkConnectRemote"));
            view.send({
                type: "kittyLinkStatus",
                gatewayRunning: true,
                gateway: { endpoint: "0.0.0.0:8765", pairingCode: "654321" },
                gatewayAddresses: ["192.168.10.49:8765"],
                fixedPairingCode: "246810",
                connected: false,
                slots: [
                    { slot: 0, valid: true, online: false, alias: "", busy: false },
                    { slot: 1, valid: true, online: true, alias: "B", rssi: -37, busy: false },
                    {
                        slot: 3,
                        valid: true,
                        online: false,
                        scanVerified: false,
                        alias: "C",
                        busy: false
                    },
                    {
                        slot: 4,
                        valid: true,
                        online: true,
                        alias: "D",
                        rssi: -45,
                        busy: true,
                        waitingClients: 1
                    }
                ]
            });
            assert.ok(view.document.getElementById("kittyLinkStatusText").textContent.includes("654321"));
            assert.ok(view.document.getElementById("kittyLinkGatewayAddress").textContent.includes("192.168.10.49"));
            assert.strictEqual(view.document.getElementById("kittyLinkPairCode").value, "246810");
            view.document.getElementById("kittyLinkPairCode").value = "135790";
            view.document.getElementById("kittyLinkSetPairCode").click();
            assert.ok(
                view.messages.some((message) => message.type === "kittyLinkSetPairingCode" && message.code === "135790")
            );
            view.document.getElementById("kittyLinkRevokeTrusted").click();
            assert.ok(view.messages.some((message) => message.type === "kittyLinkRevokeTrustedClients"));
            view.document.getElementById("kittyLinkCopyAddress").click();
            assert.ok(view.messages.some((message) => message.type === "kittyLinkCopyAddress"));
            const rows = [...view.document.querySelectorAll("#kittyLinkSlotList .kittylink-slot-row")];
            assert.strictEqual(rows.length, 4);
            assert.strictEqual(rows[0].disabled, true);
            assert.strictEqual(rows[1].disabled, false);
            assert.strictEqual(rows[2].disabled, false);
            assert.strictEqual(rows[3].disabled, false);
            assert.ok(rows[3].textContent.includes("点击排队"));
            assert.ok(rows[3].textContent.includes("排队 1"));
            rows[3].click();
            assert.ok(view.messages.some((message) => message.type === "kittyLinkConnectSlot" && message.slot === 4));
            rows[1].click();
            assert.ok(view.messages.some((message) => message.type === "kittyLinkConnectSlot" && message.slot === 1));
            view.send({
                type: "kittyLinkStatus",
                gatewayRunning: true,
                gateway: { endpoint: "0.0.0.0:8765", pairingCode: "654321" },
                connected: true,
                slot: 2,
                bridgePort: 12345,
                activeSlots: [
                    { slot: 2, bridgePort: 12345, alias: "C", primary: true },
                    { slot: 4, bridgePort: 12346, alias: "D", primary: false }
                ],
                uart: {
                    state: "ready",
                    serialOpen: true,
                    virtualComPair: { clientPort: "COM17", bridgePort: "COM18" }
                },
                slots: [
                    { slot: 2, valid: true, online: true, alias: "C", rssi: -40, busy: true },
                    { slot: 4, valid: true, online: true, alias: "D", rssi: -42, busy: true }
                ]
            });
            assert.ok(view.document.getElementById("kittyLinkStatusText").textContent.includes("2 个槽位"));
            assert.strictEqual(view.document.getElementById("kittyLinkDisconnect").disabled, false);
            assert.strictEqual(view.document.getElementById("kittyLinkConnectAll").disabled, false);
            assert.strictEqual(view.document.getElementById("kittyLinkCopyCom").disabled, false);
            assert.ok(view.document.getElementById("kittyLinkUartEndpoint").textContent.includes("COM17"));
            assert.ok(view.document.getElementById("kittyLinkUartEndpoint").textContent.includes("COM18"));
            view.document.getElementById("kittyLinkCopyCom").click();
            assert.ok(
                view.messages.some((message) => message.type === "kittyLinkCopyText" && message.text === "COM17")
            );
            view.document.getElementById("kittyLinkConnectAll").click();
            assert.ok(view.messages.some((message) => message.type === "kittyLinkConnectAll"));
            const ownedSlots = [...view.document.querySelectorAll("#kittyLinkSlotList .kittylink-slot-row.owned")];
            assert.strictEqual(ownedSlots.length, 2);
            assert.ok(ownedSlots.every((button) => !button.disabled));
            const extraOwned = ownedSlots.find((button) => button.textContent.includes("槽位 4"));
            assert.ok(extraOwned);
            extraOwned.click();
            assert.ok(
                view.messages.some((message) => message.type === "kittyLinkDisconnectSlot" && message.slot === 4)
            );
            view.send({
                type: "kittyLinkStatus",
                gatewayRunning: true,
                connected: false,
                queued: true,
                queuedSlot: 4,
                queuePosition: 2,
                slots: [
                    {
                        slot: 4,
                        valid: true,
                        online: true,
                        alias: "D",
                        rssi: -45,
                        busy: true,
                        waitingClients: 1
                    }
                ]
            });
            assert.ok(view.document.getElementById("kittyLinkStatusText").textContent.includes("第 2 位"));
            assert.strictEqual(view.document.getElementById("kittyLinkDisconnect").disabled, false);
            const queuedSlot = view.document.querySelector("#kittyLinkSlotList .kittylink-slot-row.queued");
            assert.ok(queuedSlot);
            assert.strictEqual(queuedSlot.disabled, false);
            assert.ok(queuedSlot.textContent.includes("第 2 位"));
            const disconnectCount = view.messages.filter((message) => message.type === "kittyLinkDisconnect").length;
            queuedSlot.click();
            assert.strictEqual(
                view.messages.filter((message) => message.type === "kittyLinkDisconnect").length,
                disconnectCount + 1
            );
            view.send({ type: "kittyLinkError", message: "槽位测试错误" });
            assert.strictEqual(view.document.getElementById("kittyLinkError").hidden, false);
            assert.ok(view.document.getElementById("kittyLinkError").textContent.includes("槽位测试错误"));
        } finally {
            view.close();
        }
    }

    const descriptor = {
        probe: "cmsis-dap.cfg",
        bridgedTcp: true,
        backendKind: "tcp",
        deviceId: "kittylink-slot-2",
        cmsisDapTcp: { host: "127.0.0.1", port: 4567, minTimeoutMs: 2000 },
        selection: { probe: "script-default", transport: "script-default" },
        selectionIdentity: {
            kind: "tcp",
            endpoint: "127.0.0.1:4567",
            profile: "kittylink:test:2",
            anonymous: false
        },
        inventory: { available: true, devices: [] }
    };
    const config = {
        backend: "openocd",
        openocdPath: "openocd",
        debugger: "",
        mcu: "stm32g4x.cfg",
        transport: "swd",
        adapterSpeedKhz: 0,
        cmsisDapQuirk: "auto",
        dapPowerDownOnExit: false,
        openocdFlashPreset: "",
        samplingAdapterSpeedKhz: 0
    };
    let capturedTargetRead = null;
    const pcs = new ProbeConnectionService({
        getConfig: () => config,
        prepareConnection: async () => {
            throw new Error("physical probe preflight must not run for KittyLink");
        },
        getSuccessfulConnection: () => null,
        saveSuccessfulConnection: async () => {},
        detectProbe: async () => ({ probe: "jlink.cfg", candidates: [] }),
        runOpenOcd: async (options) => {
            capturedTargetRead = options;
        }
    });
    pcs.setVirtualProbeProvider(() => descriptor);
    let prepared;
    try {
        assert.strictEqual(await pcs.resolveProbe(), "cmsis-dap.cfg");
        prepared = await pcs.prepareConnection({ executable: "openocd", target: "stm32g4x.cfg" });
        assert.strictEqual(prepared.probe, "cmsis-dap.cfg");
        assert.strictEqual(prepared.bridgedTcp, true);
        assert.strictEqual(prepared.cmsisDapTcp.port, 4567);
        assert.strictEqual(prepared.adapterBackend, "tcp");
        await pcs.readTargetIdentity({ executable: "openocd", probe: "cmsis-dap.cfg", target: "stm32g4x.cfg" });
        assert.strictEqual(capturedTargetRead.bridgedTcp, true);
        assert.strictEqual(capturedTargetRead.cmsisDapTcp.port, 4567);
    } finally {
        pcs.dispose();
    }

    const launch = {
        scriptsRoot: process.cwd(),
        probePath: "interface/cmsis-dap.cfg",
        targetPath: "target/stm32g4x.cfg"
    };
    assert.strictEqual(isVerifiedBridgedTcp({ ...descriptor, probe: "cmsis-dap.cfg" }, launch), true);
    const args = buildOpenOcdConfigArgs(launch, "swd", { ...descriptor, target: "stm32g4x.cfg" });
    assert.ok(args.includes("cmsis-dap backend tcp"));
    assert.ok(args.includes("cmsis-dap tcp host 127.0.0.1"));
    assert.ok(args.includes("cmsis-dap tcp port 4567"));
    assert.ok(args.includes("cmsis-dap tcp min_timeout 2000"));
    const adapterBackendOnly = buildOpenOcdConfigArgs(launch, "swd", {
        ...descriptor,
        bridgedTcp: undefined,
        backendKind: undefined,
        adapterBackend: "tcp"
    });
    assert.ok(adapterBackendOnly.includes("cmsis-dap backend tcp"));
    assert.ok(adapterBackendOnly.includes("cmsis-dap tcp host 127.0.0.1"));
    assert.ok(adapterBackendOnly.includes("cmsis-dap tcp port 4567"));

    const bridgeFailure = diagnoseOpenOcdFailure(
        [
            "Info : CMSIS-DAP: Connecting to 127.0.0.1:4567 using TCP backend",
            "Error: CMSIS-DAP: unable to connect to device 127.0.0.1:4567",
            "Error: unable to find a matching CMSIS-DAP device"
        ],
        {
            probe: "cmsis-dap.cfg",
            target: "stm32g4x.cfg",
            backendKind: "tcp",
            bridgedTcp: true,
            cmsisDapTcp: { host: "127.0.0.1", port: 4567, minTimeoutMs: 2000 }
        }
    );
    assert.strictEqual(bridgeFailure.code, "KITTYLINK_BRIDGE_UNAVAILABLE");
    assert.match(bridgeFailure.message, /TCP 桥/);

    let chipOptions;
    await readChipInfo(null, {
        ...descriptor,
        executable: "openocd",
        transport: "auto",
        target: "stm32g4x.cfg",
        run: async (options) => {
            chipOptions = options;
            options.onLine("0xe000ed00: 410fc241");
            options.onLine("0xe0042000: 20006469");
            options.onLine("Info : flash size = 512 kbytes");
            return { exitCode: 0, diagnostic: null, openocdTail: [] };
        }
    });
    assert.strictEqual(chipOptions.bridgedTcp, true);
    assert.strictEqual(chipOptions.cmsisDapTcp.port, 4567);

    let controlOptions;
    await controlTarget(
        {
            ...descriptor,
            executable: "openocd",
            transport: "auto",
            target: "stm32g4x.cfg",
            run: async (options) => {
                controlOptions = options;
                options.onLine("EP_CONTROL_OK halted");
                return { exitCode: 0, diagnostic: null, openocdTail: [] };
            }
        },
        "pause"
    );
    assert.strictEqual(controlOptions.bridgedTcp, true);
    assert.strictEqual(controlOptions.cmsisDapTcp.port, 4567);

    let faultOptions;
    await readFaultInfo({
        ...descriptor,
        executable: "openocd",
        transport: "auto",
        target: "stm32g4x.cfg",
        run: async (options) => {
            faultOptions = options;
            options.onLine("0xe000ed28: 00000001");
            options.onLine("0xe000ed2c: 00000000");
            return { exitCode: 0, diagnostic: null, openocdTail: [] };
        }
    });
    assert.strictEqual(faultOptions.bridgedTcp, true);
    assert.strictEqual(faultOptions.cmsisDapTcp.port, 4567);

    const fakeService = Object.create(KittyLinkService.prototype);
    fakeService.vscode = {
        workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) }
    };
    fakeService.bridge = { boundPort: 4567 };
    fakeService.slot = 2;
    fakeService.address = "192.168.1.20:8765";
    const virtual = fakeService.virtualProbeDescriptor();
    assert.strictEqual(virtual.cmsisDapTcp.port, 4567);
    assert.strictEqual(virtual.deviceId, "kittylink-slot-2");
    const virtualCard = fakeService.virtualProbeCard();
    assert.strictEqual(virtualCard.id, "kittylink:192.168.1.20:8765:2");
    assert.strictEqual(virtualCard.defaultConfig, "cmsis-dap.cfg");
    assert.strictEqual(virtualCard.selected, true);
    const connected = Object.create(ConnectedProbes.prototype);
    connected.host = {
        _kittyLinkService: { virtualProbeCard: () => virtualCard },
        _backendRouter: null,
        _context: {
            globalState: { get: () => "" },
            workspaceState: { get: () => "" }
        },
        _probeConnectionService: null
    };
    connected._usesLegacyNativeCatalog = () => false;
    connected.inventory = () => ({
        describe: () => ({ state: "none", devices: [], debugger: "" })
    });
    const secondVirtualCard = {
        ...virtualCard,
        id: "kittylink:192.168.1.20:8765:4",
        title: "KittyLink · 槽位 4",
        serial: "kittylink-slot-4",
        trustedSerial: "kittylink-slot-4",
        selected: false
    };
    connected.host._kittyLinkService = {
        virtualProbeCards: () => [virtualCard, secondVirtualCard]
    };
    assert.strictEqual(connected._appendKittyLinkCards({ available: true, devices: [], cards: [] }).cards.length, 2);
    connected.host._kittyLinkService = { virtualProbeCard: () => virtualCard };
    const view = connected.view({ available: true, devices: [], cards: [virtualCard] });
    assert.strictEqual(view.state, "selected");
    assert.strictEqual(view.deviceId, virtualCard.id);
    assert.strictEqual(view.devices[0].id, virtualCard.id);
    connected.host._kittyLinkService = {
        virtualProbeCard: () => null,
        status: () => ({ gatewayRunning: true, gateway: { serial: "" } })
    };
    connected.inventory = () => ({
        describe: () => ({
            state: "selected",
            deviceId: "usb-xrdap",
            devices: [
                {
                    id: "usb-xrdap",
                    family: "cmsis-dap",
                    name: "XR-DAP-S3",
                    selectable: true,
                    selected: true
                }
            ],
            debugger: "cmsis-dap.cfg"
        })
    });
    const managedView = connected.view({
        available: true,
        devices: [{ id: "usb-xrdap", family: "cmsis-dap", name: "XR-DAP-S3", selectable: true }],
        cards: []
    });
    assert.strictEqual(managedView.devices[0].selectable, false);
    assert.strictEqual(managedView.devices[0].reasonKey, "probe.managedByKittyLink");
    assert.strictEqual(managedView.state, "none");

    let targetReadProbes = [];
    const discovery = createOpenOcdDiscoveryFacet(
        {
            _probeConnectionService: {
                identifyTarget: async () => null,
                readListedTargets: async (probes) => {
                    targetReadProbes = probes;
                    return [[virtualCard.id, null]];
                }
            },
            _context: {
                workspaceState: {
                    get: (key) => (key === CACHE_KEYS.debugger ? "cmsis-dap.cfg" : "stm32g4x.cfg")
                }
            },
            _probeCoordinator: { anyActive: () => false },
            _resolveOpenOcdPath: async () => "openocd",
            _commandContext: () => ({ cwd: "C:/workspace" })
        },
        { get: (key, fallback) => (key === "openocdPath" ? "openocd" : fallback) },
        {}
    );
    const scan = await discovery.scanTargets({
        params: {},
        interactive: false,
        context: { aborted: false },
        assertCurrent() {},
        withLease: async (run) => run(),
        connected: {
            driverSwitching: false,
            inventory: () => ({ scan: async () => ({ inventory: { available: true, devices: [] } }) }),
            view: () => ({
                state: "selected",
                debugger: "cmsis-dap.cfg",
                devices: [view.devices[0]]
            })
        },
        unavailable: (reason) => ({ state: "unavailable", reason })
    });
    assert.notStrictEqual(scan.state, "unavailable");
    assert.strictEqual(targetReadProbes[0].device.id, virtualCard.id);
    assert.strictEqual(targetReadProbes[0].probe, "cmsis-dap.cfg");

    const deploymentHost = {
        _probeConnectionService: {
            getConfig: () => ({
                mcu: "stm32g4x.cfg",
                debugger: "cmsis-dap.cfg",
                transport: "auto"
            }),
            getSuccessfulConnection: () => prepared
        },
        _connectedProbes: { scan: async () => ({ devices: [] }) }
    };
    const deploymentIdentity = await prepareOpenOcdDeploymentIdentity(deploymentHost, {
        profile: { target: "stm32g4x.cfg" }
    });
    assert.deepStrictEqual(deploymentIdentity.bridgedIdentity, {
        kind: "tcp",
        endpoint: "127.0.0.1:4567",
        profile: "kittylink:test:2"
    });
    assert.doesNotThrow(() =>
        assertDeploymentIdentity(
            deploymentIdentity,
            {
                ...prepared,
                target: "stm32g4x.cfg",
                transport: "auto"
            },
            "C:/workspace"
        )
    );
    assert.throws(
        () =>
            assertDeploymentIdentity(
                deploymentIdentity,
                {
                    ...prepared,
                    selectionIdentity: {
                        ...prepared.selectionIdentity,
                        profile: "kittylink:192.168.10.49:1"
                    },
                    target: "stm32g4x.cfg",
                    transport: "auto"
                },
                "C:/workspace"
            ),
        { i18nKey: "deployment.changed" }
    );

    {
        const cfg = normalizeUartConfig({ baud: 115200, dataBits: 8, parity: "even", stopBits: 2 });
        const configRequest = encodeConfigRequest(cfg);
        assert.strictEqual(configRequest[0], 0x88);
        assert.strictEqual(configRequest[1], 0x01);
        assert.strictEqual(configRequest.readUInt32LE(2), 115200);
        assert.deepStrictEqual([...configRequest.subarray(6)], [8, 2, 2]);
        const exchangeRequest = encodeExchangeRequest(Buffer.from("AT\r"));
        assert.strictEqual(exchangeRequest.readUInt16LE(2), 3);
        assert.strictEqual(exchangeRequest.readUInt16LE(4), 768);
        assert.throws(() => normalizeUartConfig({ baud: 50 }), /波特率/);
        assert.throws(() => normalizeUartConfig({ baud: 115200, parity: "mark" }), /校验位/);

        const queue = new BufferQueue(4);
        queue.push(Buffer.from([1, 2, 3]));
        queue.push(Buffer.from([4, 5, 6]));
        assert.strictEqual(queue.dropped, 2);
        assert.deepStrictEqual([...queue.take(4)], [3, 4, 5, 6]);
        assert.strictEqual(queue.length, 0);

        const exchanges = [];
        const received = Buffer.from("pong");
        const session = new KittyLinkUartSession({
            exchange: async (request) => {
                exchanges.push(request);
                if (request[1] === 0x01) {
                    const body = Buffer.alloc(7);
                    body[0] = 0x88;
                    body[1] = 0;
                    body.writeUInt32LE(request.readUInt32LE(2), 2);
                    body[6] = 3;
                    return { status: "ok", retryMs: 0, body };
                }
                if (request[1] === 0x02) {
                    const tx = request.readUInt16LE(2);
                    const body = Buffer.alloc(6 + received.length);
                    body[0] = 0x88;
                    body[1] = 0;
                    body.writeUInt16LE(tx, 2);
                    body.writeUInt16LE(received.length, 4);
                    received.copy(body, 6);
                    return { status: "ok", retryMs: 0, body };
                }
                return { status: "ok", retryMs: 0, body: Buffer.from([0x88, 0]) };
            },
            getConfig: () => cfg,
            getLocalPort: () => "",
            probeBusy: () => false
        });
        session._running = true;
        assert.deepStrictEqual(await session._sendConfig(cfg), { wait: false, retryMs: 0 });
        assert.strictEqual(exchanges.at(-1)[1], 0x01);
        session.write("hello");
        assert.deepStrictEqual(await session._exchangeOnce(cfg), { wait: false, retryMs: 0 });
        assert.strictEqual(exchanges.at(-1)[1], 0x02);
        assert.deepStrictEqual([...session._rx.take(16)], [...received]);
        const parsed = parseExchangeReply(Buffer.from([0x88, 0, 1, 0, 0, 0]));
        assert.strictEqual(parsed.accepted, 1);
        assert.strictEqual(parsed.received.length, 0);
        await session.stop();
    }

    {
        const service = Object.create(KittyLinkService.prototype);
        service.slot = 2;
        service._dapInFlight = 0;
        service._lastDapAt = 0;
        service.output = { appendLine() {} };
        const bridge = service._createDapBridge({
            async dap() {
                return Buffer.from([0x05, 0x00]);
            }
        });
        assert.strictEqual(bridge.maxPacketCount, 4);
        assert.strictEqual(bridge.negotiatedLimit, 4);
        assert.strictEqual(bridge.transport.packetCount, 4);
        assert.strictEqual(await bridge.pipelineReady(), 4);
    }

    {
        let largePacketLength = 0;
        const bridge = new CmsisDapTcpBridge({
            maxPacketSize: 1019,
            transport: {
                packetSize: 1019,
                packetCount: 1,
                async dapExchange(request) {
                    if (request.length === 2 && request[0] === 0x00 && request[1] === 0xff) {
                        return Buffer.from([0x00, 0x02, 0x00, 0x04]); // firmware reports 1024
                    }
                    if (request[0] === 0x06) largePacketLength = request.length;
                    return Buffer.from([request[0], 0x00]);
                }
            }
        });
        const port = await bridge.start();
        const client = await new Promise((resolve, reject) => {
            const socket = net.createConnection({ host: "127.0.0.1", port }, () => resolve(socket));
            socket.once("error", reject);
        });
        try {
            const info = await sendBridgeDap(client, Buffer.from([0x00, 0xff]));
            assert.strictEqual(info.signature, TCP_SIGNATURE);
            assert.strictEqual(info.type, TCP_RSP_TYPE);
            assert.deepStrictEqual([...info.payload], [0x00, 0x02, 0xfb, 0x03]);
            const blockWrite = Buffer.alloc(1019, 0x11);
            blockWrite[0] = 0x06;
            const result = await sendBridgeDap(client, blockWrite);
            assert.deepStrictEqual([...result.payload], [0x06, 0x00]);
            assert.strictEqual(largePacketLength, 1019);
        } finally {
            client.destroy();
            await bridge.stop();
        }
    }

    {
        let active = 0;
        let peak = 0;
        const bridge = new CmsisDapTcpBridge({
            maxPacketSize: 1019,
            maxPacketCount: 4,
            negotiatedLimit: 4,
            pipelineReady: async () => 4,
            transport: {
                packetSize: 1019,
                packetCount: 4,
                async dapExchange(request) {
                    if (request.length === 2 && request[0] === 0x00 && request[1] === 0xff) {
                        return Buffer.from([0x00, 0x02, 0x00, 0x04]);
                    }
                    if (request.length === 2 && request[0] === 0x00 && request[1] === 0xfe) {
                        return Buffer.from([0x00, 0x01, 0x04]);
                    }
                    active += 1;
                    peak = Math.max(peak, active);
                    await new Promise((resolve) => setTimeout(resolve, 20));
                    active -= 1;
                    return Buffer.from([request[0], 0x00]);
                }
            }
        });
        const port = await bridge.start();
        const client = await new Promise((resolve, reject) => {
            const socket = net.createConnection({ host: "127.0.0.1", port }, () => resolve(socket));
            socket.once("error", reject);
        });
        try {
            const info = await sendBridgeDap(client, Buffer.from([0x00, 0xff]));
            assert.strictEqual(info.payload.length, 9);
            assert.strictEqual(info.payload.subarray(4).toString("ascii"), "DAPP\x01");
            const ack = await sendBridgeDap(client, Buffer.from([0x00, 0xfe, 0x44, 0x41, 0x50, 0x50, 0x01]));
            assert.deepStrictEqual([...ack.payload], [0x00, 0x01, 0x04]);
            const replies = await sendBridgeDapBatch(
                client,
                [1, 2, 3, 4].map((marker) => Buffer.from([0x05, marker]))
            );
            assert.deepStrictEqual(
                replies.map((reply) => [reply.payload[0], reply.payload[1]]),
                [
                    [0x05, 0],
                    [0x05, 0],
                    [0x05, 0],
                    [0x05, 0]
                ]
            );
            assert.strictEqual(peak, 4);
            assert.strictEqual(bridge.lastConnectionTelemetry.clientAckedDappV1, true);
            assert.strictEqual(bridge.lastConnectionTelemetry.finalPacketCount, 4);
        } finally {
            client.destroy();
            await bridge.stop();
        }
    }

    {
        const bridge = new CmsisDapTcpBridge({
            maxPacketSize: 1019,
            transport: {
                packetSize: 1019,
                packetCount: 1,
                async dapExchange(request) {
                    if (request[0] === 0x00 && request[1] === 0xff) {
                        return Buffer.from([0x00, 0x02, 0x00, 0x04]);
                    }
                    return Buffer.from([request[0], 0x00]);
                }
            }
        });
        const port = await bridge.start();
        const connect = () =>
            new Promise((resolve, reject) => {
                const socket = net.createConnection({ host: "127.0.0.1", port });
                const onError = (error) => reject(error);
                socket.once("error", onError);
                socket.on("error", () => {});
                socket.once("connect", () => {
                    socket.off("error", onError);
                    resolve(socket);
                });
            });
        const first = await connect();
        try {
            const firstInfo = await sendBridgeDap(first, Buffer.from([0x00, 0xff]));
            assert.deepStrictEqual([...firstInfo.payload], [0x00, 0x02, 0xfb, 0x03]);
            const second = await connect();
            const secondResponse = sendBridgeDap(second, Buffer.from([0x00, 0xff]));
            secondResponse.catch(() => {});
            await new Promise((resolve) => setTimeout(resolve, 20));
            first.destroy();
            const secondInfo = await secondResponse;
            assert.deepStrictEqual([...secondInfo.payload], [0x00, 0x02, 0xfb, 0x03]);
            second.destroy();
        } finally {
            first.destroy();
            await bridge.stop();
        }
    }

    {
        const calls = [];
        const service = Object.create(KittyLinkService.prototype);
        service.connection = {
            async release(slot) {
                calls.push(`release:${slot}`);
            },
            async lease(slot) {
                calls.push(`lease:${slot}`);
            },
            async slots() {
                return [];
            }
        };
        service.slot = 1;
        service.slots = [{ slot: 0, valid: true, online: true, busy: false }];
        service.isProbeBusy = () => false;
        service._uartSession = {
            async stop() {
                calls.push("uart-stop");
            },
            reset() {},
            async start() {
                calls.push("uart-start");
            }
        };
        service._setSlots = (slots) => {
            service.slots = slots;
        };
        service._postStatus = () => {};
        service.onConnectionChanged = () => {};
        service.virtualProbeDescriptor = () => ({ deviceId: "kittylink-slot-0" });
        const reused = await service._reuseConnectionForSlot(0);
        assert.strictEqual(reused.deviceId, "kittylink-slot-0");
        assert.strictEqual(service.slot, 0);
        assert.deepStrictEqual(calls, ["uart-stop", "release:1", "lease:0", "uart-start"]);
    }

    {
        const metrics = {};
        const slots = [
            { slot: 0, valid: true, online: true, alias: "电机板", rssi: -31, busy: false },
            { slot: 1, valid: true, online: true, alias: "云台板", rssi: -35, busy: false }
        ];
        await withFakeGateway(
            async (port) => {
                const state = new Map([
                    ["emberprobe.kittyLink.lastAddress", "192.0.2.44:8765"],
                    ["emberprobe.kittyLink.tokens", {}]
                ]);
                const updates = [];
                const prompts = [];
                const notices = [];
                const bridgeCalls = [];
                const service = Object.create(KittyLinkService.prototype);
                service.context = {
                    workspaceState: {
                        get(key, fallback) {
                            return state.has(key) ? state.get(key) : fallback;
                        },
                        async update(key, value) {
                            updates.push([key, value]);
                            state.set(key, value);
                        }
                    }
                };
                service.vscode = {
                    window: {
                        async showInputBox(options) {
                            prompts.push(options);
                            throw new Error("local gateway connection must not prompt");
                        },
                        async showQuickPick() {
                            throw new Error("direct slot connection must not show a quick pick");
                        },
                        showInformationMessage(message) {
                            notices.push(message);
                        },
                        showWarningMessage() {}
                    }
                };
                service.gateway = {
                    exitCode: null,
                    info: {
                        endpoint: `0.0.0.0:${port}`,
                        pairingCode: "654321"
                    }
                };
                service.connection = null;
                service.bridge = null;
                service.slot = null;
                service.address = "";
                service.connectionMode = "";
                service.slots = [];
                service._dapInFlight = 0;
                service._lastDapAt = 0;
                service.uartSupported = false;
                service.uartStatus = null;
                service.output = { appendLine() {} };
                service._uartSession = {
                    reset() {},
                    async start() {},
                    async stop() {},
                    status() {
                        return {
                            running: false,
                            state: "stopped",
                            reason: "",
                            lastError: "",
                            baud: 115200,
                            dataBits: 8,
                            parity: "none",
                            stopBits: 1,
                            rxBuffered: 0,
                            txQueued: 0,
                            bytesIn: 0,
                            bytesOut: 0,
                            serialOpen: false,
                            tcpEndpoint: ""
                        };
                    }
                };
                service._com0comDriverInstalled = () => false;
                service._virtualComPair = () => null;
                service._postStatus = () => {};
                service._createDapBridge = (_connection, slot) => {
                    bridgeCalls.push(slot);
                    return {
                        boundPort: 0,
                        async start() {
                            this.boundPort = 4560 + slot;
                        },
                        async stop() {}
                    };
                };

                const virtual = await service.connectInteractive({ slot: 0, remote: false });

                assert.strictEqual(virtual.deviceId, "kittylink-slot-0");
                assert.strictEqual(service.connectionMode, "local");
                assert.strictEqual(service.address, `127.0.0.1:${port}`);
                assert.strictEqual(service.slot, 0);
                assert.deepStrictEqual(bridgeCalls, [0]);
                assert.strictEqual(prompts.length, 0);
                assert.strictEqual(metrics.slotsQueries, 0);
                assert.strictEqual(metrics.helloRequests.length, 2);
                assert.strictEqual(metrics.helloRequests[0].token, "");
                assert.strictEqual(metrics.helloRequests[1].pairing_code, "654321");
                assert.strictEqual(state.get("emberprobe.kittyLink.lastAddress"), "192.0.2.44:8765");
                assert.strictEqual(state.get("emberprobe.kittyLink.tokens")[`127.0.0.1:${port}`], "issued-token");
                assert.ok(notices.some((message) => message.includes("已连接槽位 0")));
                assert.ok(updates.every(([key]) => key !== "emberprobe.kittyLink.lastAddress"));

                const active = await service.connectAllOnlineInteractive();
                assert.deepStrictEqual(active, [0, 1]);
                assert.deepStrictEqual(bridgeCalls, [0, 1]);
                assert.deepStrictEqual(
                    service.status().activeSlots.map((slot) => slot.slot),
                    [0, 1]
                );
                assert.deepStrictEqual(
                    service.virtualProbeCards().map((card) => card.serial),
                    ["kittylink-slot-0", "kittylink-slot-1"]
                );
                assert.strictEqual(await service.disconnectSlot(1), true);
                assert.deepStrictEqual(
                    service.status().activeSlots.map((slot) => slot.slot),
                    [0]
                );
                await service.disconnect({ quiet: true });
            },
            { pairingCode: "654321", helloSlots: slots, slots, metrics }
        );
    }

    {
        const leaseCalls = [];
        const released = [];
        const notices = [];
        const connection = {
            async lease(slot, options) {
                leaseCalls.push({ slot, wait: options?.wait });
                return leaseCalls.length === 1
                    ? { ok: true, slot, waiting: true, queue_position: 2 }
                    : { ok: true, slot, waiting: false };
            },
            async release(slot) {
                released.push(slot);
                return { ok: true, slot };
            },
            close() {}
        };
        const service = Object.create(KittyLinkService.prototype);
        service.connection = null;
        service.bridge = null;
        service.slot = null;
        service.queuedSlot = null;
        service.queuePosition = null;
        service._queueWait = null;
        service.queuePollIntervalMs = 2;
        service.address = "";
        service.connectionMode = "";
        service.uartSupported = true;
        service.slots = [];
        service.output = { appendLine() {} };
        service.vscode = { window: { showInformationMessage: (message) => notices.push(message) } };
        service.status = () => ({ openOcdReady: true });
        service._uartSession = {
            reset() {},
            async start() {},
            async stop() {}
        };
        service._postStatus = () => {};
        service.onConnectionChanged = () => {};
        service._createDapBridge = () => ({
            boundPort: 23456,
            async start() {},
            async stop() {}
        });

        const queued = service._enterQueue(
            connection,
            0,
            { waiting: true, queue_position: 2 },
            {
                address: "192.168.1.20:8765",
                mode: "remote",
                uartSupported: true,
                slots: [{ slot: 0, valid: true, online: true, alias: "底盘", busy: true, waitingClients: 2 }]
            }
        );
        assert.deepStrictEqual(queued, { queued: true, slot: 0, queuePosition: 2 });
        assert.strictEqual(service.queuedSlot, 0);
        assert.strictEqual(service.slot, null);

        for (let attempt = 0; attempt < 100 && !service.bridge; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 2));
        }
        assert.ok(service.bridge);
        assert.strictEqual(service.slot, 0);
        assert.strictEqual(service.queuedSlot, null);
        assert.deepStrictEqual(leaseCalls, [
            { slot: 0, wait: true },
            { slot: 0, wait: true }
        ]);
        assert.ok(notices.some((message) => message.includes("已轮到槽位 0")));

        await service.disconnect({ quiet: true });
        assert.deepStrictEqual(released, [0]);
        assert.strictEqual(service.slots[0].busy, false);
    }

    {
        let leaseCalls = 0;
        const released = [];
        let closed = false;
        const connection = {
            async lease() {
                leaseCalls += 1;
                return { ok: true, waiting: true, queue_position: 1 };
            },
            async release(slot) {
                released.push(slot);
                return { ok: true, slot };
            },
            close() {
                closed = true;
            }
        };
        const service = Object.create(KittyLinkService.prototype);
        service.connection = null;
        service.bridge = null;
        service.slot = null;
        service.queuedSlot = null;
        service.queuePosition = null;
        service._queueWait = null;
        service.queuePollIntervalMs = 20;
        service.address = "";
        service.connectionMode = "";
        service.uartSupported = false;
        service.slots = [];
        service.output = { appendLine() {} };
        service.vscode = { window: { showInformationMessage() {} } };
        service._uartSession = { reset() {}, async start() {}, async stop() {} };
        service._postStatus = () => {};
        service.onConnectionChanged = () => {};
        service._enterQueue(
            connection,
            1,
            { waiting: true, queue_position: 1 },
            {
                address: "192.168.1.20:8765",
                mode: "remote",
                uartSupported: false,
                slots: [{ slot: 1, valid: true, online: true, alias: "", busy: true, waitingClients: 1 }]
            }
        );
        await service.disconnect({ quiet: true });
        await new Promise((resolve) => setTimeout(resolve, 30));
        assert.deepStrictEqual(released, [1]);
        assert.strictEqual(closed, true);
        assert.strictEqual(leaseCalls, 0);
        assert.strictEqual(service.queuedSlot, null);
        assert.strictEqual(service.bridge, null);
    }

    {
        const service = Object.create(KittyLinkService.prototype);
        service.connection = { close() {} };
        service.bridge = { boundPort: 4101 };
        service.slot = 1;
        service.address = "192.168.1.20:8765";
        service.connectionMode = "remote";
        service.slots = [
            { slot: 1, valid: true, online: true, alias: "云台", busy: true },
            { slot: 3, valid: true, online: true, alias: "底盘", busy: true }
        ];
        service.extraSessions = new Map([
            [
                3,
                {
                    slot: 3,
                    connection: { close() {} },
                    bridge: { boundPort: 4103 },
                    address: "192.168.1.20:8765",
                    mode: "remote"
                }
            ]
        ]);
        service.probeConnectionService = {
            getSuccessfulConnection: () => ({ probeSerial: "kittylink-slot-3", deviceId: "kittylink:remote:3" })
        };

        const cards = service.virtualProbeCards();
        assert.strictEqual(cards.length, 2);
        assert.strictEqual(cards.find((card) => card.serial === "kittylink-slot-1").selected, false);
        assert.strictEqual(cards.find((card) => card.serial === "kittylink-slot-3").selected, true);
        assert.strictEqual(service.virtualProbeDescriptor({ probeSerial: "kittylink-slot-3" }).cmsisDapTcp.port, 4103);
        assert.strictEqual(service.virtualProbeDescriptor({ probeSerial: "kittylink-slot-1" }).cmsisDapTcp.port, 4101);
    }

    {
        const connected = [];
        const service = Object.create(KittyLinkService.prototype);
        service.connection = { close() {} };
        service.bridge = { boundPort: 4201, async stop() {} };
        service.slot = 1;
        service.address = "127.0.0.1:8765";
        service.connectionMode = "local";
        service.extraSessions = new Map();
        service.connectingAll = false;
        service.slots = [
            { slot: 1, valid: true, online: true, alias: "云台", busy: true },
            { slot: 3, valid: true, online: true, alias: "底盘", busy: false },
            { slot: 4, valid: true, online: true, alias: "传感器", busy: false },
            { slot: 5, valid: true, online: false, alias: "离线", busy: false }
        ];
        service.output = { appendLine() {} };
        service.vscode = { window: { showInformationMessage() {}, showWarningMessage() {} } };
        service._postStatus = () => {};
        service._setSlots = (slots) => {
            service.slots = slots;
        };
        service.onConnectionChanged = () => {};
        service.refreshSlots = async () => service.slots;
        service._connectExtraSlot = async (slot) => {
            connected.push(slot);
            const connection = {
                released: [],
                closed: false,
                async release(value) {
                    this.released.push(value);
                },
                close() {
                    this.closed = true;
                }
            };
            const session = {
                slot,
                connection,
                bridge: { boundPort: 4200 + slot, async stop() {} },
                address: service.address,
                mode: service.connectionMode
            };
            service.extraSessions.set(slot, session);
            return session;
        };

        const active = await service.connectAllOnlineInteractive();
        assert.deepStrictEqual(active, [1, 3, 4]);
        assert.deepStrictEqual(connected, [3, 4]);
        assert.strictEqual(service.slots.find((slot) => slot.slot === 5).busy, false);
        assert.strictEqual(await service.disconnectSlot(3), true);
        assert.strictEqual(service.extraSessions.has(3), false);
        assert.strictEqual(service.slots.find((slot) => slot.slot === 3).busy, false);
    }

    {
        const service = Object.create(KittyLinkService.prototype);
        service.connection = null;
        service.bridge = null;
        service.slot = null;
        service.extraSessions = new Map();
        service.connectingAll = false;
        service.slots = [{ slot: 0, valid: true, online: true, alias: "底盘", busy: false }];
        service._postStatus = () => {};
        service._setSlots = (slots) => {
            service.slots = slots;
        };
        service.onConnectionChanged = () => {};
        service.vscode = { window: { showInformationMessage() {}, showWarningMessage() {} } };
        service.output = { appendLine() {} };
        service.refreshSlots = async () => service.slots;
        service.connectInteractive = async ({ slot }) => {
            service.connection = { close() {} };
            service.bridge = { boundPort: 4300 + slot };
            service.slot = slot;
            service.address = "127.0.0.1:8765";
            service.connectionMode = "local";
            return service.virtualProbeDescriptor();
        };
        assert.deepStrictEqual(await service.connectAllOnlineInteractive(), [0]);
        assert.strictEqual(service.slot, 0);
    }

    console.log("KittyLink gateway client, virtual probe and OpenOCD TCP tests passed");
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
