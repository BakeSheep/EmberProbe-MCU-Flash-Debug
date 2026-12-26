"use strict";

const path = require("path");
const { createHash } = require("crypto");
const { Event, OutputEvent } = require("@vscode/debugadapter");
const { t } = require("../i18n");
const { SYSTEM_CLOCK } = require("../samplingClock");
const { EM_ARM, readElf32Header, readSectionEntries } = require("../elfFormat");
const { MAX_ELF_BYTES, inspectElf } = require("../elfFile");
const { readBoundedFile } = require("../deployment/schema");

const MAX_ENTRIES = 4096;
const READ_BYTES = 4096;
const VERIFY_MS = 120000;

// Compare file-backed, immutable allocated sections at runtime addresses (VMA).
// PT_LOAD may also contain padding, headers and writable initializers.
function runtimeSections(bytes, external) {
    const h = readElf32Header(bytes);
    if (
        h.machine !== EM_ARM ||
        !h.phnum ||
        h.phnum > MAX_ENTRIES ||
        h.phentsize < 32 ||
        h.phoff + h.phnum * h.phentsize > bytes.length ||
        !h.shnum ||
        h.shnum > MAX_ENTRIES
    )
        throw new Error("Invalid ARM runtime image");
    const loads = [];
    for (let i = 0; i < h.phnum; i++) {
        const at = h.phoff + i * h.phentsize;
        if (bytes.readUInt32LE(at) !== 1) continue;
        const offset = bytes.readUInt32LE(at + 4),
            addr = bytes.readUInt32LE(at + 8);
        const size = bytes.readUInt32LE(at + 16),
            memory = bytes.readUInt32LE(at + 20);
        if (size > memory || offset + size > bytes.length || addr + memory > 0x100000000)
            throw new Error("Invalid load range");
        if (size) loads.push({ addr, offset, size });
    }
    const sections = [];
    let total = 0;
    for (const { type, flags, addr, offset, size } of readSectionEntries(bytes, h)) {
        if ((flags & 3) !== 2 || type === 8 || !size) continue;
        const end = addr + size;
        total += size;
        const mappedExternal =
            external &&
            addr >= external.base &&
            end <= external.end &&
            ((addr >= 0x60000000 && end <= 0xa0000000) || (addr >= 0xc0000000 && end <= 0xe0000000));
        if (
            (end > 0x40000000 && !mappedExternal) ||
            total > MAX_ELF_BYTES ||
            !loads.some(
                (load) => addr >= load.addr && end <= load.addr + load.size && addr - load.addr === offset - load.offset
            )
        )
            throw new Error("Unverified runtime section mapping");
        sections.push({ addr, data: bytes.subarray(offset, offset + size) });
    }
    sections.sort((a, b) => a.addr - b.addr);
    if (!sections.length || sections.some((s, i) => i && sections[i - 1].addr + sections[i - 1].data.length > s.addr))
        throw new Error("Missing or overlapping runtime sections");
    return sections;
}

class RuntimeVerifier {
    constructor(session, clock = SYSTEM_CLOCK) {
        this.session = session;
        this.clock = clock;
        this.generation = 0;
        this.sections = null;
        this.sha256 = "";
    }

    async prepare(file, external) {
        this.sha256 = "";
        this.sections = null;
        this.file = path.resolve(file);
        try {
            const { bytes } = await readBoundedFile(path.dirname(this.file), path.basename(this.file), MAX_ELF_BYTES);
            this.sha256 = createHash("sha256").update(bytes).digest("hex");
            this.sections = runtimeSections(bytes, external);
        } catch {
            // A missing section table or an unsafe address is never evidence of a match.
            this.sections = null;
        }
    }

    publish(status, checkedBytes = 0, extra = {}) {
        const body = {
            scope: "runtime",
            status,
            elfSha256: this.sha256,
            epoch: this.session.executionEpoch,
            checkedBytes,
            ...extra
        };
        this.session.sendEvent(new Event("emberprobe.firmwareConsistency", body));
        return body;
    }

    invalidate() {
        this.generation++;
        this.publish("unknown");
    }

    async verify() {
        const session = this.session;
        const epoch = session.executionEpoch;
        const generation = ++this.generation;
        const current = () =>
            generation === this.generation &&
            epoch === session.executionEpoch &&
            !session.running &&
            !session.ended &&
            !session.disconnecting;
        if (!current()) return;
        this.publish("unknown");
        if (!this.sections) return;
        const deadline = this.clock.now() + VERIFY_MS;
        let checked = 0;
        const guard = () => {
            if (!current() || this.clock.now() >= deadline) throw new Error("Stale or expired verification");
        };
        try {
            // GDB must read the target, not substitute local read-only data or a previous cached page.
            guard();
            await session.mi.command("-gdb-set trust-readonly-sections off");
            guard();
            await session.mi.command('-interpreter-exec console "maintenance flush dcache"');
            for (const { addr, data } of this.sections) {
                for (let i = 0; i < data.length; i += READ_BYTES) {
                    guard();
                    const expected = data.subarray(i, i + READ_BYTES);
                    const start = addr + i;
                    const result = await session.mi.command(
                        `-data-read-memory-bytes 0x${start.toString(16)} ${expected.length}`
                    );
                    guard();
                    let hex = "";
                    for (const part of result.memory || []) {
                        if (
                            typeof part.contents !== "string" ||
                            part.contents.length + hex.length > expected.length * 2 ||
                            !/^(?:[a-f0-9]{2})+$/i.test(part.contents) ||
                            BigInt(part.begin) !== BigInt(start + hex.length / 2)
                        )
                            throw new Error("Invalid target read");
                        hex += part.contents;
                    }
                    if (hex.length !== expected.length * 2) throw new Error("Short target read");
                    const actual = Buffer.from(hex, "hex");
                    if (!actual.equals(expected)) {
                        const address = start + actual.findIndex((v, j) => v !== expected[j]);
                        const message = t(session.lang, "deployment.runtimeMismatch", {
                            address: "0x" + address.toString(16).padStart(8, "0")
                        });
                        session.sendEvent(new OutputEvent(message + "\n", "stderr"));
                        return this.publish("mismatch", checked, { address });
                    }
                    checked += actual.length;
                }
            }
            // Refuse a match if the executable was rebuilt while GDB was loading or reading it.
            if ((await inspectElf(this.file)).sha256 !== this.sha256) throw new Error("Debug ELF changed");
            guard();
            return this.publish("match", checked, { checkedAt: this.clock.now() });
        } catch {
            if (current()) return this.publish("unknown", checked);
        }
    }
}

module.exports = { RuntimeVerifier, runtimeSections };
