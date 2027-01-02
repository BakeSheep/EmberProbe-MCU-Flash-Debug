"use strict";

const assert = require("node:assert/strict");
const { scenario } = require("./helpers/scenario");
const { FakeClock } = require("./helpers/fake-clock");
const { createResultPages } = require("../src/mcp/resultPages");
const { project } = require("../src/mcp/projections");
const { fitPage } = require("../src/services/agentPage");
const { sampleRows } = require("../src/services/agentPlans");
const { failure } = require("../src/mcp/results");

(async () => {
    const clock = new FakeClock();
    const pages = createResultPages(clock);
    await scenario("Walk byte-limited register groups and long symbol names without gaps", () => {
        const registers = Array.from({ length: 80 }, (_, i) => ({ path: "GPIO" + i, description: "温度".repeat(200) }));
        const seen = [];
        let start = 0;
        do {
            const page = registers.slice(start);
            const p = fitPage(
                { start, peripherals: [{ registers: page.slice(0, 10) }, { registers: page.slice(10) }] },
                "peripherals",
                start,
                true
            );
            seen.push(...p.peripherals.flatMap((g) => g.registers));
            assert.ok(Buffer.byteLength(JSON.stringify(p)) <= 32000);
            if (p.nextStart === undefined) break;
            assert.equal(p.nextStart, seen.length);
            start = p.nextStart;
        } while (start < registers.length);
        assert.deepEqual(seen, registers);
        const symbols = fitPage({ symbols: registers, count: 80, nextStart: 100 }, "symbols", 20);
        assert.equal(symbols.nextStart, 20 + symbols.symbols.length);
        assert.equal(symbols.count, symbols.symbols.length);
        assert.ok(symbols.count < 80);
        assert.equal(fitPage({ symbols: [{ name: "X".repeat(50000) }, {}] }, "symbols", 0).nextStart, 1);
    });
    await scenario("Replay scalar rows, preserving timestamps and precision without moving dynamic metadata", () => {
        const scalar = {
            type: "u64",
            value: "18446744073709551615",
            valueText: "0xFFFFFFFFFFFFFFFF",
            address: "0x20000000",
            requestedName: "n"
        };
        const samples = Array.from({ length: 1000 }, (_, timestamp) => ({
            timestamp,
            values: { n: scalar, m: { ...scalar, requestedName: "m" } }
        }));
        const compact = sampleRows(samples);
        assert.equal(compact.columns[0].name, "n");
        let page = pages.first("sample", compact);
        assert.ok(page.resultCursor);
        const rows = [];
        while (page) {
            assert.equal(page.resultOffset, rows.length);
            rows.push(...page.rows);
            page = page.resultCursor ? pages.read("sample", page.resultCursor) : null;
        }
        assert.deepEqual(
            rows,
            samples.map(({ timestamp }) => [
                timestamp,
                [scalar.value, scalar.valueText],
                [scalar.value, scalar.valueText]
            ])
        );
        samples[55].values.n = { ...scalar, address: "0x20000100" };
        assert.deepEqual(sampleRows(samples), { samples });
    });
    await scenario("Preserve batch failures on the first page and in all-failed diagnostics", () => {
        const failedIndices = [0, 32, 63];
        const results = Array.from({ length: 64 }, (_, index) =>
            failedIndices.includes(index)
                ? { index, error: { code: "FAIL", message: "bad " + index } }
                : { index, data: "a".repeat(3200) }
        );
        const value = { failedIndices, results, status: "partial" };
        for (const reply of [
            pages.first("batch", value),
            JSON.parse(failure({ code: "FAILED", details: value }).content[0].text)
        ]) {
            assert.deepEqual(
                reply.failureReasons,
                failedIndices.map((index) => ({ index, code: "FAIL", message: "bad " + index }))
            );
        }
    });
    await scenario(
        "Reject oversized single entries with resultTooLarge and reject mixed, forged or expired cursors",
        async () => {
            const value = { data: '"中文🌱'.repeat(20000), nextStart: 30 };
            const tooLarge = pages.first("window", value);
            assert.equal(tooLarge.resultTooLarge, true);
            assert.equal(tooLarge.resultCursor, undefined);
            assert.equal(tooLarge.jsonPart, undefined);
            assert.equal(tooLarge.nextStart, 30);
            assert.ok(tooLarge.hint);

            const batch = { results: Array.from({ length: 40 }, (_, i) => ({ i, text: "a".repeat(1500) })) };
            const first = pages.first("window", batch);
            const cursor = first.resultCursor;
            assert.ok(cursor);
            for (const [scope, token] of [
                ["other", cursor],
                ["window", cursor + ".1"],
                ["window", "unknown.1"]
            ])
                assert.throws(() => pages.read(scope, token), { code: "RESULT_CURSOR_STALE" });
            let page = first;
            const collected = [];
            while (page) {
                assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 24000);
                collected.push(...page.results);
                page = page.resultCursor ? pages.read("window", page.resultCursor) : null;
            }
            assert.deepEqual(collected, batch.results);
            assert.deepEqual(pages.read("window", cursor), pages.read("window", cursor));
            await clock.advance(300000);
            assert.throws(() => pages.read("window", cursor), { code: "RESULT_CURSOR_STALE" });
            assert.equal(clock.tasks.size, 0);
        }
    );
    await scenario("Only remove duplicate status, region and epoch metadata", () => {
        const sampling = { limits: { max: 1 }, settings: { clock: { limits: { max: 1 }, speed: 2 } } };
        const config = { backendStatus: { id: 1 }, elf: "elf", warnings: ["warning"] };
        const status = project("workspace_status", { config, capabilities: { id: 1 }, sampling });
        assert.ok(!status.config.backendStatus);
        assert.deepEqual(status.sampling.settings.clock, { speed: 2 });
        assert.deepEqual(project("workspace_status", { config }).config, config);
        const available = { backend: "a", providerId: "a", state: "available", reason: null, action: null };
        const unavailable = { ...available, state: "missing", reason: "offline", action: "reconnect" };
        const other = { ...available, providerId: "b" };
        const capabilities = { backend: "a", capabilities: { available, unavailable, other } };
        const projected = project("workspace_status", { capabilities });
        assert.deepEqual(projected.capabilities.capabilities, {
            available: { state: "available" },
            unavailable: { state: "missing", reason: "offline", action: "reconnect" },
            other
        });
        assert.deepEqual(project("workspace_config", { updated: ["elf"], config }).config, {
            elf: "elf",
            warnings: ["warning"]
        });
        assert.equal(project("sampling_control", sampling).limits.max, 1);
        const detail = { name: "a", region: "rom" };
        const memory = project("elf_analyze", {
            flash: { sections: [detail] },
            regions: [{ sections: [detail] }, { sections: [{ name: "b" }] }]
        });
        assert.deepEqual(memory.regions, [{ sectionRefs: ["flash.sections[0]"] }, { sections: [{ name: "b" }] }]);
        const debug = project("debug_evaluate", {
            sessionId: "a",
            results: [
                { sessionId: "a", result: "1" },
                { sessionId: "b", result: "2" }
            ]
        });
        assert.deepEqual(debug.results, [{ result: "1" }, { sessionId: "b", result: "2" }]);
    });
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
