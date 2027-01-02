"use strict";

function send(msg) {
    const body = Buffer.from(JSON.stringify(msg), "utf8");
    process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
}

let buffer = Buffer.alloc(0);
let seq = 1;

function handle(msg) {
    if (msg.type !== "request") return;
    if (msg.command === "initialize") {
        send({
            seq: seq++,
            type: "response",
            request_seq: msg.seq,
            success: true,
            command: "initialize",
            body: { supportsConfigurationDoneRequest: true }
        });
        send({
            seq: seq++,
            type: "event",
            event: "emberprobe.firmwareConsistency",
            body: { scope: "runtime", status: "unknown", epoch: 1 }
        });
        send({ seq: seq++, type: "event", event: "initialized" });
        return;
    }
    if (msg.command === "threads") {
        send({
            seq: seq++,
            type: "response",
            request_seq: msg.seq,
            success: true,
            command: "threads",
            body: { threads: [{ id: 1, name: "main" }] }
        });
        return;
    }
    if (msg.command === "setBreakpoints" || msg.command === "setFunctionBreakpoints") {
        const bps = Array.isArray(msg.arguments?.breakpoints) ? msg.arguments.breakpoints : [];
        send({
            seq: seq++,
            type: "response",
            request_seq: msg.seq,
            success: true,
            command: msg.command,
            body: {
                breakpoints: bps.map((bp, index) => ({
                    id: index + 1,
                    verified: true,
                    ...(bp.line !== undefined ? { line: bp.line } : {})
                }))
            }
        });
        return;
    }
    if (msg.command === "disconnect") {
        send({ seq: seq++, type: "response", request_seq: msg.seq, success: true, command: "disconnect", body: {} });
        setTimeout(() => process.exit(0), 20);
        return;
    }
    send({
        seq: seq++,
        type: "response",
        request_seq: msg.seq,
        success: true,
        command: msg.command,
        body: { echo: msg.arguments || null }
    });
}

process.stdin.on("data", (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (true) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const header = buffer.subarray(0, end).toString("ascii");
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) {
            buffer = buffer.subarray(end + 4);
            continue;
        }
        const len = Number(m[1]);
        const bodyEnd = end + 4 + len;
        if (buffer.length < bodyEnd) return;
        const text = buffer.subarray(end + 4, bodyEnd).toString("utf8");
        buffer = buffer.subarray(bodyEnd);
        handle(JSON.parse(text));
    }
});
