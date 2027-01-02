"use strict";
const http = require("http");
const crypto = require("crypto");
const path = require("path");
const { serializeError: serializeDiagnostic } = require("./services/errorEnvelope");
const { BRIDGE_PROTOCOL, MIN_CLIENT_PROTOCOL } = require("./agent/bridgeLocator");

const MAX_BODY = 64 * 1024;
const CHANNELS = new Set(["skill", "mcp"]);

function jsonReplacer(_key, value) {
    if (typeof value === "number") {
        if (Object.is(value, -0)) return "-0";
        if (!Number.isFinite(value)) {
            if (Number.isNaN(value)) return "NaN";
            return value > 0 ? "Infinity" : "-Infinity";
        }
    }
    return value;
}

function stringifyJson(value, space) {
    return JSON.stringify(value, jsonReplacer, space);
}

function serializeError(error) {
    return { code: error?.code || "BRIDGE_ERROR", ...serializeDiagnostic(error) };
}

function decodeHeader(value, limit) {
    if (typeof value !== "string" || !value || value.length > limit * 3) return undefined;
    try {
        const decoded = decodeURIComponent(value);
        return decoded.length <= limit && !/[\0\r\n]/.test(decoded) ? decoded : undefined;
    } catch {
        return undefined;
    }
}

// Caller identity only locates and audits callers and is not authentication: any process of the same user can forge
// these headers.
function requestMeta(headers) {
    const channel = String(headers["x-emberprobe-channel"] || "").toLowerCase();
    if (!CHANNELS.has(channel)) return undefined;
    const meta = { channel };
    const client = decodeHeader(headers["x-emberprobe-client"], 200);
    if (client) meta.client = client;
    return meta;
}

class AgentBridge {
    constructor(workspace, handler) {
        this.workspace = path.resolve(workspace);
        this.handler = handler;
        this.server = null;
        this.token = crypto.randomBytes(24).toString("hex");
        this.startedAt = "";
    }

    async start() {
        try {
            return await this.startServer();
        } catch (error) {
            try {
                await this.stop();
            } catch (cleanupError) {
                error.cleanupError = cleanupError;
            }
            throw error;
        }
    }

    async startServer() {
        if (this.server) return this.descriptor();
        this.server = http.createServer((request, response) => this._receive(request, response));
        await new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(0, "127.0.0.1", () => resolve(undefined));
        });
        this.startedAt = new Date().toISOString();
        return this.descriptor();
    }

    descriptor() {
        const address = this.server?.address();
        return {
            protocol: BRIDGE_PROTOCOL,
            minClientProtocol: MIN_CLIENT_PROTOCOL,
            host: "127.0.0.1",
            port: address && typeof address === "object" ? address.port : 0,
            token: this.token,
            pid: process.pid,
            workspace: this.workspace,
            startedAt: this.startedAt || new Date().toISOString()
        };
    }

    _receive(request, response) {
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        let receiving = true;
        let size = 0;
        const chunks = [];
        const fail = (status, code, message) => {
            receiving = false;
            chunks.length = 0;
            if (response.writableEnded || response.destroyed) return;
            response.statusCode = status;
            // Let Node flush the response before closing the socket. Destroying the
            // request here can discard the 413 response and reset the client.
            response.setHeader("Connection", "close");
            response.end(stringifyJson({ ok: false, error: { code, message } }));
            request.resume();
        };
        request.on("error", () => fail(400, "BAD_REQUEST", "Request stream failed"));
        request.on("aborted", () => fail(400, "BAD_REQUEST", "Request was aborted"));
        const port = request.socket.localPort;
        const host = String(request.headers.host || "").toLowerCase();
        if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
            fail(403, "FORBIDDEN_HOST", "Forbidden host");
            return;
        }
        if (request.method !== "POST" || request.url !== "/v1/call") {
            fail(404, "NOT_FOUND", "Unknown endpoint");
            return;
        }
        const expected = Buffer.from(`Bearer ${this.token}`, "utf8");
        const supplied = Buffer.from(String(request.headers.authorization || ""), "utf8");
        if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
            fail(401, "UNAUTHORIZED", "Invalid Agent Bridge token");
            return;
        }
        // An inline IOC can expand to six JSON bytes per input byte. Verify the method again after parsing.
        const limit = request.headers["x-emberprobe-method"] === "cubemx.init" ? MAX_BODY + 6 * 1024 * 1024 : MAX_BODY;
        if (Number(request.headers["content-length"]) > limit) {
            fail(413, "REQUEST_TOO_LARGE", "Request is too large");
            return;
        }
        const meta = requestMeta(request.headers);
        const abortListeners = new Set();
        let aborted = false;
        const context = {
            get aborted() {
                return aborted;
            },
            onAbort(fn) {
                if (aborted) fn();
                else abortListeners.add(fn);
                return () => abortListeners.delete(fn);
            }
        };
        const onDisconnected = () => {
            if (response.writableEnded || aborted) return;
            aborted = true;
            for (const fn of [...abortListeners]) {
                try {
                    fn();
                } catch {
                    /* ignore */
                }
            }
            abortListeners.clear();
        };
        request.on("aborted", onDisconnected);
        response.on("close", onDisconnected);
        request.on("data", (chunk) => {
            if (!receiving) return;
            size += chunk.length;
            if (size > limit) fail(413, "REQUEST_TOO_LARGE", "Request is too large");
            else chunks.push(chunk);
        });
        request.on("end", async () => {
            if (!receiving || request.aborted) return;
            receiving = false;
            try {
                const body = Buffer.concat(chunks).toString("utf8");
                chunks.length = 0;
                const payload = JSON.parse(body || "{}");
                if (
                    size > MAX_BODY &&
                    (payload.method !== "cubemx.init" ||
                        typeof payload.params?.content !== "string" ||
                        size - Buffer.byteLength(JSON.stringify(payload.params.content)) > MAX_BODY)
                )
                    throw Object.assign(new Error("Request is too large"), {
                        code: "REQUEST_TOO_LARGE",
                        statusCode: 413
                    });
                if (!/^[a-z][a-zA-Z0-9.]*$/.test(payload.method || "")) {
                    throw Object.assign(new Error("Invalid method"), { code: "INVALID_METHOD" });
                }
                const result = await this.handler(payload.method, payload.params || {}, meta, context);
                if (!response.writableEnded && !response.destroyed) response.end(stringifyJson({ ok: true, result }));
            } catch (error) {
                if (response.writableEnded || response.destroyed) return;
                response.statusCode = Number(error.statusCode) || 400;
                response.end(stringifyJson({ ok: false, error: serializeError(error) }));
            }
        });
    }

    async stop() {
        const server = this.server;
        this.server = null;
        if (server)
            await new Promise((resolve) => {
                server.close(resolve);
                server.closeAllConnections();
            });
    }
}

module.exports = { AgentBridge, MAX_BODY, serializeError, jsonReplacer, stringifyJson, requestMeta };
