"use strict";

const net = require("net");
const { TCP_REQ_TYPE, TCP_RSP_TYPE, TCP_SIGNATURE, encodeTcpDapPacket } = require("./nearDapProtocol");

/**
 * Localhost CMSIS-DAP TCP bridge matching OpenOCD's `cmsis_dap_backend tcp` protocol.
 * Serves one client at a time so stateful SWD sequences are never interleaved.
 */
class NearDapTcpBridge {
    /**
     * @param {{ transport: { dapExchange: (req: Buffer) => Promise<Buffer>, transferAbort?: () => Promise<void>, packetSize?: number }, host?: string, port?: number }} options
     */
    constructor({ transport, host = "127.0.0.1", port = 0 }) {
        this.transport = transport;
        this.host = host;
        this.port = port;
        this.boundPort = 0;
        this._server = null;
        this._activeSocket = null;
        this._closed = false;
    }

    async start() {
        if (this._server) return this.boundPort;
        return new Promise((resolve, reject) => {
            const server = net.createServer((socket) => this._handleClient(socket));
            server.once("error", reject);
            server.listen(this.port, this.host, () => {
                server.removeListener("error", reject);
                this._server = server;
                const addr = server.address();
                this.boundPort = typeof addr === "object" && addr ? addr.port : this.port;
                resolve(this.boundPort);
            });
        });
    }

    _handleClient(socket) {
        if (this._closed || this._activeSocket) {
            socket.destroy();
            return;
        }
        this._activeSocket = socket;
        socket.setNoDelay(true);
        const maxLen = this.transport.packetSize || 512;
        let rxBuf = Buffer.alloc(0);
        let chain = Promise.resolve();
        let handledAny = false;
        let cleaned = false;

        const enqueuePacket = (req) => {
            handledAny = true;
            if (req.length === 1 && req[0] === 0x07) {
                if (typeof this.transport.transferAbort === "function") {
                    void this.transport.transferAbort().catch(() => {});
                } else {
                    void this.transport.dapExchange(req).catch(() => {});
                }
                return;
            }
            const isPktCountQuery = req.length >= 2 && req[0] === 0x00 && req[1] === 0xfe;
            chain = chain
                .then(async () => {
                    if (socket.destroyed || this._closed) return;
                    let rsp = await this.transport.dapExchange(req);
                    // OpenOCD's cmsis_dap_tcp backend expects packet_count = 1 for non-blocking peek_socket.
                    if (isPktCountQuery && rsp.length >= 3 && rsp[0] === 0x00 && rsp[1] === 0x01 && rsp[2] > 1) {
                        rsp = Buffer.concat([Buffer.from([0x00, 0x01, 1]), rsp.subarray(3)]);
                    }
                    if (!socket.destroyed && !this._closed) {
                        socket.write(encodeTcpDapPacket(rsp, TCP_RSP_TYPE));
                    }
                })
                .catch(() => {
                    socket.destroy();
                });
        };

        socket.on("data", (chunk) => {
            rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
            while (rxBuf.length >= 8) {
                const sig = rxBuf.readUInt32LE(0);
                const len = rxBuf.readUInt16LE(4);
                const type = rxBuf[6];
                if (sig !== TCP_SIGNATURE || type !== TCP_REQ_TYPE || len < 1 || len > maxLen) {
                    socket.destroy();
                    return;
                }
                if (rxBuf.length < 8 + len) break;
                const req = Buffer.from(rxBuf.subarray(8, 8 + len));
                rxBuf = rxBuf.length > 8 + len ? rxBuf.subarray(8 + len) : Buffer.alloc(0);
                enqueuePacket(req);
            }
        });

        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            if (this._activeSocket === socket) this._activeSocket = null;
            if (handledAny && !this._closed) {
                void chain.catch(() => {}).then(() => this.transport.dapExchange(Buffer.from([0x03])).catch(() => {}));
            }
        };
        socket.on("close", cleanup);
        socket.on("error", cleanup);
    }

    async stop() {
        this._closed = true;
        if (this._activeSocket) {
            this._activeSocket.destroy();
            this._activeSocket = null;
        }
        const server = this._server;
        this._server = null;
        if (!server) return;
        await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
}

module.exports = { NearDapTcpBridge };
