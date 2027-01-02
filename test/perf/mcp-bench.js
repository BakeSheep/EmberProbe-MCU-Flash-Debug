"use strict";
// Run with Node. Use the same script with EMBER_BENCH_ROOT pointing at a baseline checkout.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const root = process.env.EMBER_BENCH_ROOT || path.resolve(__dirname, "../..");
const load = (file) => require(path.join(root, "src", file));
const { AgentService } = load("services/agentService");
const { AgentBridge } = load("agentBridge");
const { BridgeRegistry } = load("services/bridgeRegistry");
const { locate, refreshWorkspace, REGISTRY_DIR } = load("agent/bridgeLocator");
const { callVia } = load("agent/client");
const { SamplingArchive } = load("services/samplingArchive");
const { ChartHistoryService } = load("services/chartHistoryService");
const { AgentOperations } = load("services/agentOperations");
const base = fs.mkdtempSync(path.join(os.tmpdir(), "ember-mcp-bench-"));
const registry = (process.env.EMBERPROBE_BRIDGE_REGISTRY = path.join(base, REGISTRY_DIR));
async function measure(label, fn, count = 200) {
    const times = [];
    let last;
    for (let i = -count / 10; i < count; i++) {
        const start = performance.now();
        last = await fn();
        if (i >= 0) times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const ms = (p) => Number(times[Math.ceil(count * p) - 1].toFixed(3));
    console.log(label, {
        p50: ms(0.5),
        p95: ms(0.95),
        jsonBytes: Array.isArray(last)
            ? last.reduce((n, p) => n + Buffer.byteLength(JSON.stringify(p)), 0)
            : Buffer.byteLength(JSON.stringify(last))
    });
    return last;
}
async function bridge() {
    const service = new AgentService({
        Bridge: AgentBridge,
        workspaceProvider: () => base,
        registry: new BridgeRegistry({ storageDir: base, hostApp: "Test Host" }),
        handlers: { "config.get": () => ({ active: "A" }) }
    });
    try {
        await service.start();
        let k = 1;
        for (const size of [1, 16, 64]) {
            while (k < size) {
                const instanceId = k.toString(16).padStart(32, "0");
                const primaryWorkspace = path.join(base, String(k++));
                fs.writeFileSync(
                    path.join(registry, instanceId + ".json"),
                    JSON.stringify({
                        instanceId,
                        primaryWorkspace,
                        workspaceFolders: [primaryWorkspace],
                        pid: process.pid
                    })
                );
            }
            const binding = locate(base);
            await measure(size + " locate", () => locate(base));
            await measure(size + " call", () => callVia({ name: "mcp" }, base, "config.get", {}));
            if (refreshWorkspace) {
                await measure(size + " bound", () => refreshWorkspace(binding));
                await measure(size + " bound call", () =>
                    callVia({ name: "mcp", located: refreshWorkspace(binding) }, base, "config.get", {})
                );
            }
        }
    } finally {
        await service.stop();
    }
}
async function history() {
    const archive = new SamplingArchive({ rootDir: path.join(base, "samples") });
    const worker = new ChartHistoryService();
    const entry = { watchKey: "chart", panelId: 1, ready: true };
    const sampling = {
        running: true,
        start: () => assert.fail("started sampling"),
        stop: () => assert.fail("stopped sampling")
    };
    const ops = new AgentOperations(
        {
            _sampling: sampling,
            _focusedLivePanel: () => entry,
            _livePanels: new Map([[1, entry]]),
            _samplingArchive: archive,
            _chartHistory: worker,
            _debugSamplingScope: (key) => key
        },
        {
            vscode: { workspace: { isTrusted: true, workspaceFolders: [{ uri: { fsPath: base } }] } },
            clock: { now: () => 40000 }
        }
    );
    const variables = ["a", "b", "c", "d"];
    let calls = 0;
    const service = new AgentService({
        Bridge: AgentBridge,
        workspaceProvider: () => base,
        registry: new BridgeRegistry({ storageDir: base, hostApp: "Test Host" }),
        handlers: { "variables.exportCsv": (p) => ops.exportCsv(p), "chart.history.query": (p) => ops.queryHistory(p) }
    });
    await service.start();
    const via = { name: "mcp" };
    const request = (method, p) => {
        calls++;
        return callVia(via, base, method, p);
    };
    const range = { variables: ["b"], from: 38000, to: 40000 };
    const compare = async (label, fn) => {
        calls = 0;
        const value = await measure(label, fn, 50);
        console.log("calls per run", calls / 55);
        return value;
    };
    try {
        for (let i = 0; i < 30000; i += 1000)
            archive.appendFrames(
                Array.from({ length: 1000 }, (_, j) => ({
                    timestampMs: 10000 + i + j,
                    samples: variables.map((name, n) => ({ name, value: i + j + n }))
                })),
                "chart"
            );
        await archive.flush();
        assert.equal(archive.status("chart").rows, 30000);
        await measure("all CSV", () => ops.exportCsv({ variables }), 20);
        const csv = await compare("2s CSV via Bridge", () => request("variables.exportCsv", range));
        assert.equal(csv.rowCount, 2000);
        const lines = csv.csv.trim().split(/\r?\n/).slice(1);
        assert.equal(lines.length, 2000);
        const values = lines.map((line) => Number(line.split(",").at(-1)));
        assert.deepEqual(
            values,
            Array.from({ length: 2000 }, (_, j) => 28001 + j)
        );
        if (ops.queryHistory) {
            await measure("export file", () => ops.exportCsv({ variables, outputPath: "bench.csv" }), 20);
            const summary = await compare("2s summary via Bridge", () =>
                request("chart.history.query", { ...range, summaryOnly: true })
            );
            assert.equal(summary.rows, values.length);
            assert.ok(Math.abs(summary.summary[0].mean - 29000.5) < 1e-8);
            const pages = await compare("2s raw via Bridge", async () => {
                const result = [];
                let page;
                do {
                    page = await request("chart.history.query", {
                        ...(page ? { cursor: page.nextCursor } : range),
                        maxPoints: 1000
                    });
                    result.push(page);
                } while (page.nextCursor);
                return result;
            });
            assert.deepEqual(
                pages.flatMap((p) => p.points),
                values.map((v, i) => [38000 + i, v])
            );
            assert.equal(sampling.running, true);
            const page = await measure(
                "last 2s summary",
                () => ops.queryHistory({ variables: ["b"], lastSeconds: 2, summaryOnly: true }),
                20
            );
            assert.equal(page.rows, 2000);
            assert.equal(page.summary[0].last, 30000);
            await measure("last 2s first 200", () => ops.queryHistory({ variables: ["b"], lastSeconds: 2 }), 20);
        }
    } finally {
        await service.stop();
        await worker.dispose();
        await archive.dispose();
    }
}
(async () => {
    try {
        await bridge();
        await history();
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
