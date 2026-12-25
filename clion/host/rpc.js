"use strict";

const { StringDecoder } = require("string_decoder");
const { EventEmitter } = require("events");

/**
 * Bidirectional NDJSON JSON-RPC 2.0 connection over arbitrary Readable/Writable streams.
 */
class RpcConnection extends EventEmitter {
    /**
     * @param {NodeJS.ReadableStream} input
     * @param {NodeJS.WritableStream} output
     */
    constructor(input, output) {
        super();
        this._input = input;
        this._output = output;
        this._nextId = 1;
        this._decoder = new StringDecoder("utf8");
        this._buffer = "";
        this._closed = false;
        this._pending = new Map();
        this._requestHandlers = new Map();
        this._notificationHandlers = new Map();

        this._onData = (chunk) => this._handleData(chunk);
        this._onEnd = () => this.close();
        this._onError = (error) => {
            this.emit("error", error);
            this.close();
        };

        this._input.on("data", this._onData);
        this._input.on("end", this._onEnd);
        this._input.on("close", this._onEnd);
        this._input.on("error", this._onError);
        if (typeof this._input.resume === "function") this._input.resume();
    }

    get closed() {
        return this._closed;
    }

    onRequest(method, handler) {
        this._requestHandlers.set(method, handler);
        return () => {
            if (this._requestHandlers.get(method) === handler) this._requestHandlers.delete(method);
        };
    }

    onNotification(method, handler) {
        let handlers = this._notificationHandlers.get(method);
        if (!handlers) {
            handlers = new Set();
            this._notificationHandlers.set(method, handlers);
        }
        handlers.add(handler);
        return () => handlers.delete(handler);
    }

    notify(method, params = undefined) {
        if (this._closed) return false;
        const message = { jsonrpc: "2.0", method };
        if (params !== undefined) message.params = params;
        return this._write(message);
    }

    request(method, params = undefined, timeoutMs = 30000) {
        if (this._closed) return Promise.reject(new Error(`RPC connection closed before sending ${method}`));
        const id = this._nextId++;
        const message = { jsonrpc: "2.0", id, method };
        if (params !== undefined) message.params = params;
        return new Promise((resolve, reject) => {
            const timer =
                timeoutMs > 0
                    ? setTimeout(() => {
                          if (!this._pending.delete(id)) return;
                          reject(Object.assign(new Error(`RPC request timed out: ${method}`), { code: "RPC_TIMEOUT" }));
                      }, timeoutMs)
                    : null;
            if (timer && typeof timer.unref === "function") timer.unref();
            this._pending.set(id, { resolve, reject, timer });
            if (!this._write(message)) {
                this._pending.delete(id);
                if (timer) clearTimeout(timer);
                reject(new Error(`Failed to write RPC request: ${method}`));
            }
        });
    }

    close() {
        if (this._closed) return;
        this._closed = true;
        this._input.off("data", this._onData);
        this._input.off("end", this._onEnd);
        this._input.off("close", this._onEnd);
        this._input.off("error", this._onError);
        for (const [id, entry] of this._pending.entries()) {
            this._pending.delete(id);
            if (entry.timer) clearTimeout(entry.timer);
            entry.reject(new Error("RPC connection closed"));
        }
        this.emit("close");
    }

    _write(payload) {
        if (this._closed || !this._output || this._output.destroyed) return false;
        try {
            this._output.write(JSON.stringify(payload) + "\n");
            return true;
        } catch (error) {
            this.emit("error", error);
            return false;
        }
    }

    _handleData(chunk) {
        this._buffer += Buffer.isBuffer(chunk) ? this._decoder.write(chunk) : String(chunk);
        let newlineIndex;
        while ((newlineIndex = this._buffer.indexOf("\n")) >= 0) {
            const line = this._buffer.slice(0, newlineIndex).trim();
            this._buffer = this._buffer.slice(newlineIndex + 1);
            if (!line) continue;
            let message;
            try {
                message = JSON.parse(line);
            } catch (error) {
                this.emit("protocolError", error, line);
                continue;
            }
            this._dispatch(message);
        }
    }

    _dispatch(message) {
        if (!message || typeof message !== "object") return;
        if (Object.prototype.hasOwnProperty.call(message, "id") && !message.method) {
            const pending = this._pending.get(message.id);
            if (!pending) return;
            this._pending.delete(message.id);
            if (pending.timer) clearTimeout(pending.timer);
            if (message.error) {
                const err = Object.assign(new Error(message.error.message || "RPC error"), {
                    code: message.error.code,
                    data: message.error.data
                });
                pending.reject(err);
            } else {
                pending.resolve(message.result);
            }
            return;
        }

        if (typeof message.method !== "string") return;

        if (!Object.prototype.hasOwnProperty.call(message, "id")) {
            const handlers = this._notificationHandlers.get(message.method);
            if (handlers) {
                for (const handler of [...handlers]) {
                    try {
                        Promise.resolve(handler(message.params)).catch((error) => this.emit("handlerError", error));
                    } catch (error) {
                        this.emit("handlerError", error);
                    }
                }
            }
            return;
        }

        const handler = this._requestHandlers.get(message.method);
        if (!handler) {
            this._write({
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32601, message: `Method not found: ${message.method}` }
            });
            return;
        }

        Promise.resolve()
            .then(() => handler(message.params))
            .then(
                (result) => {
                    this._write({ jsonrpc: "2.0", id: message.id, result: result === undefined ? null : result });
                },
                (error) => {
                    this._write({
                        jsonrpc: "2.0",
                        id: message.id,
                        error: {
                            code: typeof error?.code === "number" ? error.code : -32000,
                            message: error?.message || String(error),
                            data: error?.data
                        }
                    });
                }
            );
    }
}

module.exports = { RpcConnection };
