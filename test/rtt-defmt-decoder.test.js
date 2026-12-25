"use strict";

const assert = require("assert");
const { EventEmitter } = require("events");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const {
    MAX_PENDING_BYTES,
    MAX_PENDING_CHUNKS,
    RttDefmtDecoder,
    colorizeDefmtLine,
    formatDefmtFrame
} = require("../src/rttDefmtDecoder");

function fakeChild() {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.written = [];
    child.stdinEnded = false;
    child.killed = false;
    child.stdin.write = (data) => {
        child.written.push(String(data));
        return true;
    };
    child.stdin.end = () => {
        child.stdinEnded = true;
    };
    child.kill = () => {
        child.killed = true;
        child.emit("close", 0);
    };
    return child;
}

(async () => {
    await scenario("formatDefmtFrame formats timestamp, level, message and location", () => {
        assert.strictEqual(
            formatDefmtFrame({
                timestamp: "0.001234",
                level: "info",
                message: "boot ok",
                file: "src/main.rs",
                line: 42
            }),
            "0.001234 [INFO] boot ok (src/main.rs:42)\n"
        );
        assert.strictEqual(formatDefmtFrame({ message: "plain" }), "plain\n");
        assert.strictEqual(
            formatDefmtFrame({ level: "warn", message: "careful", file: "lib.rs" }),
            "[WARN] careful (lib.rs)\n"
        );
        assert.strictEqual(formatDefmtFrame(null), "");
    });

    await scenario("colorizeDefmtLine applies SGR color to defmt level tags with or without prefixes", () => {
        assert.strictEqual(colorizeDefmtLine("[ERROR] fault"), "\x1b[31m[ERROR]\x1b[0m fault");
        assert.strictEqual(
            colorizeDefmtLine("[12:00:00.000] 0.12 [WARN] low battery"),
            "[12:00:00.000] 0.12 \x1b[33m[WARN]\x1b[0m low battery"
        );
        assert.strictEqual(colorizeDefmtLine("plain line"), "plain line");
    });

    await scenario(
        "RttDefmtDecoder streams NDJSON chunks, splits stdout lines, reports malformed frames and stops cleanly",
        async () => {
            const clock = new FakeClock();
            const child = fakeChild();
            const spawned = [];
            const emitted = [];
            const errors = [];
            const decoder = new RttDefmtDecoder({
                executable: "/fake/emberprobe-probe-rs",
                elfPath: "/fw/app.elf",
                elfSha256: "abc123",
                clock,
                spawn: (exe, args) => {
                    spawned.push({ exe, args });
                    return child;
                },
                onText: (text) => emitted.push(text),
                onError: (error) => errors.push(error)
            });
            const starting = decoder.start();
            assert.deepStrictEqual(spawned, [
                { exe: "/fake/emberprobe-probe-rs", args: ["--defmt-decode", "/fw/app.elf"] }
            ]);
            child.stdout.emit(
                "data",
                Buffer.from('{"event":"ready","encoding":"rzcobs","hasTimestamp":true,"locations":true}\n')
            );
            const ready = await starting;
            assert.deepStrictEqual(ready, {
                encoding: "rzcobs",
                hasTimestamp: true,
                locations: true,
                framesDecoded: 0,
                malformedFrames: 0,
                droppedInputBytes: 0,
                elfSha256: "abc123"
            });

            decoder.feed(Buffer.from([0x05, 0x2a, 0x3b, 0x00]));
            decoder.feed(Buffer.from([0xff, 0x00]));
            assert.strictEqual(child.written.length, 1, "only one request is in flight at a time");
            assert.strictEqual(child.written[0], '{"op":"feed","hex":"052a3b00"}\n');

            // Split the JSON response across two stdout chunks.
            child.stdout.emit(
                "data",
                Buffer.from(
                    '{"ok":true,"frames":[{"level":"info","timestamp":"0.005","message":"hello 42","file":"src/main.rs","line":10}]'
                )
            );
            child.stdout.emit("data", Buffer.from(',"malformed":0}\n'));
            assert.strictEqual(emitted.length, 1);
            assert.strictEqual(emitted[0], "0.005 [INFO] hello 42 (src/main.rs:10)\n");
            assert.strictEqual(child.written.length, 2, "next queued feed pumps once previous reply arrives");
            assert.strictEqual(child.written[1], '{"op":"feed","hex":"ff00"}\n');

            child.stdout.emit("data", Buffer.from('{"ok":true,"frames":[],"malformed":2}\n'));
            assert.strictEqual(emitted[1], "[defmt] skipped 2 malformed frames\n");

            decoder.reset();
            assert.strictEqual(child.written[2], '{"op":"reset"}\n');
            child.stdout.emit("data", Buffer.from('{"ok":true}\n'));

            assert.deepStrictEqual(decoder.stats(), {
                encoding: "rzcobs",
                hasTimestamp: true,
                locations: true,
                framesDecoded: 1,
                malformedFrames: 2,
                droppedInputBytes: 0,
                elfSha256: "abc123"
            });

            const stopping = decoder.stop();
            assert.strictEqual(child.written[3], '{"op":"close"}\n');
            assert.strictEqual(child.stdinEnded, true);
            child.emit("close", 0);
            await stopping;
            assert.deepStrictEqual(errors, []);
        }
    );

    await scenario(
        "RttDefmtDecoder maps missing ELF, missing table, missing binary and old helpers to coded errors",
        async () => {
            const clock = new FakeClock();
            const noElf = new RttDefmtDecoder({ executable: "/fake/helper", elfPath: "", clock });
            await assert.rejects(noElf.start(), { code: "RTT_DEFMT_ELF_REQUIRED" });

            const missingTableChild = fakeChild();
            const missingTable = new RttDefmtDecoder({
                executable: "/fake/helper",
                elfPath: "/fw/plain.elf",
                clock,
                spawn: () => missingTableChild
            });
            const pendingTable = missingTable.start();
            missingTableChild.stdout.emit(
                "data",
                Buffer.from('{"event":"error","code":"RTT_DEFMT_TABLE_MISSING","message":"no .defmt section"}\n')
            );
            missingTableChild.emit("close", 1);
            await assert.rejects(pendingTable, { code: "RTT_DEFMT_TABLE_MISSING" });

            const enoentChild = fakeChild();
            const enoent = new RttDefmtDecoder({
                executable: "/missing/helper",
                elfPath: "/fw/app.elf",
                clock,
                spawn: () => enoentChild
            });
            const pendingEnoent = enoent.start();
            enoentChild.emit("error", Object.assign(new Error("not found"), { code: "ENOENT" }));
            await assert.rejects(pendingEnoent, { code: "RTT_DEFMT_HELPER_UNAVAILABLE" });

            const oldChild = fakeChild();
            const oldHelper = new RttDefmtDecoder({
                executable: "/old/helper",
                elfPath: "/fw/app.elf",
                clock,
                spawn: () => oldChild
            });
            const pendingOld = oldHelper.start(50);
            await clock.advance(50);
            await assert.rejects(pendingOld, { code: "RTT_DEFMT_HELPER_OLD" });
            await clock.advance(1000);
            assert.strictEqual(oldChild.killed, true);
        }
    );

    await scenario("defmt stdout preserves UTF-8 split inside messages and file names", async () => {
        const child = fakeChild();
        const emitted = [];
        const decoder = new RttDefmtDecoder({
            executable: "/fake/helper",
            elfPath: "/fw/app.elf",
            clock: new FakeClock(),
            spawn: () => child,
            onText: (text) => emitted.push(text)
        });
        const starting = decoder.start();
        child.stdout.emit("data", Buffer.from('{"event":"ready"}\n'));
        await starting;
        decoder.feed(Buffer.of(1));
        const line = Buffer.from('{"ok":true,"frames":[{"message":"温度 🌡️","file":"驱动.rs","line":3}]}\n');
        for (const byte of line) child.stdout.emit("data", Buffer.of(byte));
        assert.deepStrictEqual(emitted, ["温度 🌡️ (驱动.rs:3)\n"]);
        const stopping = decoder.stop();
        child.emit("close", 0);
        await stopping;
    });

    await scenario("Enforce the defmt reply byte limit per line and stop dispatch after failure", async () => {
        const line = Buffer.from(JSON.stringify({ ok: true, frames: [{ message: "温".repeat(350000) }] }) + "\n");
        const ready = Buffer.from('{"event":"ready"}\n');
        const next = Buffer.from('{"ok":true,"frames":[{"message":"stale"}]}\n');
        for (const chunks of [
            [Buffer.concat([ready, line, next])],
            [ready, line.subarray(0, -4), Buffer.concat([line.subarray(-4), next])],
            [ready, Buffer.from("null\n"), next]
        ]) {
            const child = fakeChild();
            const errors = [];
            const emitted = [];
            const decoder = new RttDefmtDecoder({
                elfPath: "app.elf",
                clock: new FakeClock(),
                spawn: () => child,
                onError: (error) => errors.push(error.code),
                onText: (text) => emitted.push(text)
            });
            const starting = decoder.start();
            for (const chunk of chunks) child.stdout.emit("data", chunk);
            await starting;
            child.emit("close", 0);
            assert.deepStrictEqual(errors, ["RTT_DEFMT_INIT_FAILED"]);
            assert.strictEqual(emitted.length, 0);
        }
    });

    await scenario("RttDefmtDecoder bounds queued input and reports unexpected helper exits", async () => {
        const clock = new FakeClock();
        const child = fakeChild();
        const errors = [];
        const decoder = new RttDefmtDecoder({
            executable: "/fake/helper",
            elfPath: "/fw/app.elf",
            clock,
            spawn: () => child,
            onError: (error) => errors.push(error)
        });
        const starting = decoder.start();
        child.stdout.emit(
            "data",
            Buffer.from('{"event":"ready","encoding":"rzcobs","hasTimestamp":false,"locations":false}\n')
        );
        await starting;

        const ack = () => child.stdout.emit("data", Buffer.from('{"ok":true}\n'));
        for (let i = 0; i < MAX_PENDING_CHUNKS * 6; i++) decoder.feed(Buffer.of(1, 2));
        assert.strictEqual(decoder.stats().droppedInputBytes, MAX_PENDING_CHUNKS * 5 * 2);
        assert.strictEqual(decoder._queue.length, MAX_PENDING_CHUNKS);
        for (let i = 0; i < MAX_PENDING_CHUNKS; i++) ack();
        assert.deepStrictEqual(
            child.written.map((line) => JSON.parse(line).op),
            [...Array(MAX_PENDING_CHUNKS).fill("feed"), "reset"]
        );
        decoder.feed(Buffer.of(3));
        const oversized = Buffer.alloc(MAX_PENDING_BYTES + 1);
        decoder.feed(oversized);
        decoder.feed(oversized);
        assert.strictEqual(decoder.stats().droppedInputBytes, MAX_PENDING_CHUNKS * 10 + oversized.length * 2);
        decoder.feed(Buffer.of(4));
        ack();
        ack();
        ack();
        assert.deepStrictEqual(
            child.written.slice(-3).map((line) => JSON.parse(line)),
            [{ op: "feed", hex: "03" }, { op: "reset" }, { op: "feed", hex: "04" }]
        );

        child.stderr.emit("data", Buffer.from("unexpected panic"));
        child.emit("close", 1);
        assert.strictEqual(errors.length, 1);
        assert.strictEqual(errors[0].code, "RTT_DEFMT_INIT_FAILED");
    });

    console.log("RTT defmt decoder tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
