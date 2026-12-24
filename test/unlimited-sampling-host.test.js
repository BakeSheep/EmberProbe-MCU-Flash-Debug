"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { loadProvider } = require("./helpers/load-provider");
const { render } = require("./helpers/render-webview");
const { getLiveWatchContent } = require("../src/liveWatchView");

function createProvider() {
    const config = { get: (key, fallback) => fallback };
    const Provider = loadProvider({ workspace: { getConfiguration: () => config } });
    const provider = Object.create(Provider.prototype);
    const state = new Map();
    const plans = [];
    const panelMessages = [];
    provider._context = {
        workspaceState: {
            get: (key) => state.get(key),
            update: async (key, value) => state.set(key, value)
        }
    };
    provider._sampling.intervalMs = 33;
    provider._sampling._unlimitedRequested = false;
    provider._debugBridge = { hasSession: false };
    provider._sampling.consumerTypes = () => ({
        graphs: new Map([["graph", new Map([["tick", "u32"]])]]),
        sidebar: new Map()
    });
    provider._sampling.activeReadPlan = () => [{ name: "tick", address: 0x20000000, size: 4 }];
    provider._sampling.session = { setSamplingPlan: (plan) => plans.push(plan) };
    provider._livePanels = new Map([[1, { post: (message) => panelMessages.push(message) }]]);
    return { provider, state, plans, panelMessages };
}

(async () => {
    const { provider, state, plans, panelMessages } = createProvider();

    // Invalid requests keep the persisted choice untouched.
    await assert.rejects(provider._sampling.setUnlimited("yes"), { code: "INVALID_PARAMS" });
    assert.strictEqual(state.size, 0);
    assert.strictEqual(plans.length, 0);

    // The slider notch needs no setting: the choice persists per workspace and re-applies the plan immediately.
    assert.strictEqual(await provider._sampling.setUnlimited(true), true);
    assert.strictEqual(state.get("liveWatch.unlimitedSampling"), true);
    assert.strictEqual(plans.at(-1).unlimited, true);
    assert.strictEqual(plans.at(-1).graphIntervalMs, 33, "the 200 Hz-capped interval is kept for fallback paths");
    assert.deepStrictEqual(
        plans.at(-1).graphItems.map((item) => item.name),
        ["tick"]
    );
    assert.deepStrictEqual(panelMessages.at(-1), { type: "liveUnlimited", enabled: true });
    assert.strictEqual(provider.unlimitedSamplingConfigurationChanged, undefined, "there is no gating setting");

    // Debug sessions keep their own read plan; toggling must not push a standalone plan into them.
    const before = plans.length;
    provider._debugBridge.hasSession = true;
    await provider._sampling.setUnlimited(false);
    assert.strictEqual(plans.length, before);
    assert.deepStrictEqual(panelMessages.at(-1), { type: "liveUnlimited", enabled: false });
    provider._debugBridge.hasSession = false;
    let finishSave;
    const updateState = provider._context.workspaceState.update;
    provider._context.workspaceState.update = () => new Promise((resolve) => (finishSave = resolve));
    const savingUnlimited = provider._sampling.setUnlimited(true);
    assert.strictEqual(plans.at(-1).unlimited, true, "apply the plan before workspace persistence finishes");
    finishSave();
    await savingUnlimited;
    provider._context.workspaceState.update = updateState;
    await provider._sampling.setUnlimited(false);

    // Status exposes the worker statistics, with safe defaults for sessions without them.
    provider._samplingCoordinator = { status: () => ({}), backpressured: false };
    provider._sampling.session.stats = () => ({
        effectiveIntervalMs: 0,
        actualHz: 812.5,
        bytesPerSecond: 65000,
        unlimited: true,
        unlimitedActive: true,
        unlimitedSuppressedReason: null,
        limitedBy: "host",
        hostHoldMs: 240
    });
    let status = provider._sampling.status();
    assert.strictEqual(status.effectiveIntervalMs, 0);
    assert.strictEqual(status.unlimitedActive, true);
    assert.strictEqual(status.limitedBy, "host");
    assert.strictEqual(status.hostHoldMs, 240);
    assert.strictEqual(status.bytesPerSecond, 65000);
    provider._sampling.session.stats = () => ({ effectiveIntervalMs: 33, actualHz: 30 });
    status = provider._sampling.status();
    assert.strictEqual(status.unlimited, false);
    assert.strictEqual(status.unlimitedActive, false);
    assert.strictEqual(status.unlimitedSuppressedReason, null);
    assert.strictEqual(status.limitedBy, null);
    assert.strictEqual(status.hostHoldMs, 0);
    assert.strictEqual(status.bytesPerSecond, 0);

    // Archive budget: the write rate over ~10 s gives the remaining recording time; a full archive reports zero.
    provider._samplingArchive = { writtenBytes: 0, queuedBytes: 0, maxBytes: 100 * 1024 * 1024, limitReached: false };
    assert.strictEqual(provider._samplingArchiveBudget(0).remainingSeconds, null, "no rate before one second");
    provider._samplingArchive.writtenBytes = 1024 * 1024;
    let budget = provider._samplingArchiveBudget(2000);
    assert.strictEqual(budget.bytesPerSecond, 512 * 1024);
    assert.strictEqual(budget.remainingSeconds, 198);
    assert.strictEqual(budget.usedBytes, 1024 * 1024);
    for (let t = 2250; t <= 20000; t += 250) provider._samplingArchiveBudget(t);
    budget = provider._samplingArchiveBudget(20000);
    assert.strictEqual(budget.bytesPerSecond, 0, "the estimate follows the recent rate, not the session average");
    assert.strictEqual(budget.remainingSeconds, null);
    provider._samplingArchive.limitReached = true;
    assert.strictEqual(provider._samplingArchiveBudget(20250).remainingSeconds, 0);
    delete provider._samplingArchive;

    // Configuration stays at 200 Hz; unlimited is a separate UI-only flag. OpenOCD accepts down to 0.01 ms.
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
    const properties = Object.assign({}, ...pkg.contributes.configuration.map((group) => group.properties));
    assert.strictEqual(properties["emberprobe.sampleFrequencyHz"].maximum, 200);
    assert.strictEqual(properties["emberprobe.experimental.unlimitedSampling.enabled"], undefined);
    await assert.rejects(provider._agentOps.controlSampling("start", { intervalMs: 0.001 }), {
        code: "INVALID_PARAMS"
    });

    const graph = render(getLiveWatchContent({ panelId: 3 }, "en"));
    try {
        graph.assertHealthy();
        const doc = graph.document;
        const slider = doc.getElementById("frequencyPreset");
        const field = doc.getElementById("frequencyField");
        assert.strictEqual(doc.getElementById("unlimited"), null, "the old toolbar toggle is removed");
        assert.strictEqual(slider.max, "4", "the unlimited notch is always offered");
        assert.ok(!graph.messages.some((m) => m.type === "setUnlimitedSampling"));
        slider.value = "4";
        slider.dispatchEvent(new graph.window.Event("input"));
        assert.deepStrictEqual(graph.messages.at(-1), { type: "setUnlimitedSampling", enabled: true, panelId: 3 });

        graph.send({ type: "liveUnlimited", enabled: true });
        assert(!field.classList.contains("is-unlimited"), "unlimited changes the track, not the input decoration");
        assert.strictEqual(doc.getElementById("frequency").value, "-");
        assert.strictEqual(doc.getElementById("frequency").disabled, false, "a numeric edit can exit unlimited");

        graph.send({
            type: "liveStatus",
            running: true,
            actualHz: 640,
            bytesPerSecond: 32000,
            effectiveIntervalMs: 0,
            p95DurationMs: 1.4,
            unlimitedActive: true,
            unlimitedSuppressedReason: null,
            limitedBy: "probe",
            hostHoldMs: 0
        });
        const rate = doc.getElementById("rate");
        assert.strictEqual(rate.textContent, "32.0kb/s | 640.0Hz");
        assert.ok(rate.title.includes("Target: unlimited"));
        assert.ok(!/Infinity|NaN/.test(rate.title), "a zero interval must not render as an infinite rate");
        assert.ok(field.title.startsWith("Available only during standalone sampling"));
        assert.ok(field.title.includes("Limited by probe throughput"));

        graph.send({
            type: "chartValues",
            samples: [],
            actualHz: 902.25,
            bytesPerSecond: 64000,
            unlimitedActive: true,
            limitedBy: "host"
        });
        assert.strictEqual(rate.textContent, "64.0kb/s | 902.3Hz");
        assert.ok(field.title.includes("Limited by extension processing"));
        graph.send({ type: "setLang", lang: "zh" });
        assert.strictEqual(rate.textContent, "64.0kb/s | 902.3Hz");
        graph.send({ type: "liveCompositeSample", samples: [], actualHz: 800, bytesPerSecond: 12345 });
        assert.strictEqual(rate.textContent, "12.3kb/s | 800.0Hz");
        graph.send({ type: "setLang", lang: "en" });

        // Debug sessions suppress the mode: frequency input is usable again and the reason is shown.
        graph.send({
            type: "liveStatus",
            running: true,
            actualHz: 30,
            bytesPerSecond: 0,
            effectiveIntervalMs: 33,
            unlimitedActive: false,
            unlimitedSuppressedReason: "debug",
            limitedBy: null
        });
        assert.strictEqual(rate.textContent, "0.0kb/s | 30.0Hz");
        assert.strictEqual(doc.getElementById("frequency").disabled, false);
        assert.ok(field.title.includes("inactive during debug sessions"));
        graph.send({ type: "liveStatus", running: false, actualHz: 0, bytesPerSecond: 99999 });
        graph.send({ type: "chartValues", samples: [], actualHz: 900, bytesPerSecond: 99999 });
        assert.strictEqual(rate.textContent, "0.0kb/s | 0.0Hz", "late telemetry cannot restore stopped rates");

        graph.send({ type: "liveUnlimited", enabled: false });
        assert.strictEqual(slider.max, "4");
        assert.strictEqual(doc.getElementById("frequency").value, "30");

        // A nearly full archive keeps remaining time out of the rate text (shown in tooltip) and warns at 10 min and 1 min.
        graph.send({ type: "liveStatus", running: true, actualHz: 900, bytesPerSecond: 64000 });
        const values = (remainingSeconds) =>
            graph.send({
                type: "chartValues",
                samples: [],
                actualHz: 900,
                bytesPerSecond: 64000,
                archive: { usedBytes: 1, maxBytes: 2, bytesPerSecond: 1, remainingSeconds }
            });
        values(7200);
        assert.strictEqual(rate.textContent, "64.0kb/s | 900.0Hz", "a distant limit stays out of the toolbar");
        assert.strictEqual(rate.title.includes("archive"), false);
        values(1800);
        assert.strictEqual(rate.textContent, "64.0kb/s | 900.0Hz", "rate bar hides archive countdown");
        assert.ok(rate.title.includes("archive 30:00 left"), "tooltip retains archive remaining time");
        const archive = () => doc.querySelector('#lwNotice [data-notice-id="archive"]');
        assert.strictEqual(archive(), null);
        values(590);
        assert.ok(archive().classList.contains("notice--warning"));
        assert.ok(archive().textContent.includes("reach its limit in 09:50"), archive().textContent);
        assert.ok(archive().textContent.includes("samplingArchiveMaxMiB"));
        const first = archive();
        values(500);
        assert.strictEqual(archive(), first, "each threshold warns once");
        values(45);
        assert.ok(archive().textContent.includes("reach its limit in 00:45"));
        values(5000);
        assert.strictEqual(rate.title.includes("archive"), false, "raising the limit clears archive tooltip suffix");
        values(400);
        assert.ok(archive().textContent.includes("reach its limit in 06:40"), "raising the limit re-arms the warnings");
        // Explicit archiveBudget updates immediately refresh warnings, tooltip, and clear stale full-archive errors.
        graph.send({
            type: "archiveBudget",
            archive: { usedBytes: 1, maxBytes: 100, bytesPerSecond: 1, remainingSeconds: 45, limitReached: false }
        });
        assert.strictEqual(doc.getElementById("chartViewStatus").textContent, "1 B / 100 B");
        assert.ok(archive().textContent.includes("reach its limit in 00:45"), "lowering the limit warns immediately");
        assert.ok(rate.title.includes("archive 00:45 left"));
        graph.send({
            type: "archiveBudget",
            archive: { usedBytes: 1, maxBytes: 1000, bytesPerSecond: 1, remainingSeconds: 400, limitReached: false }
        });
        assert.ok(
            archive().textContent.includes("reach its limit in 06:40"),
            "raising the limit updates the warning immediately"
        );
        assert.ok(rate.title.includes("archive 06:40 left"));
        graph.send({
            type: "archiveBudget",
            archive: { usedBytes: 1, maxBytes: 2000, bytesPerSecond: 1, remainingSeconds: 700, limitReached: false }
        });
        assert.strictEqual(archive(), null, "explicit raise above 10 min clears the warning immediately");
        assert.ok(rate.title.includes("archive 11:40 left"));
        graph.send({
            type: "chartValues",
            samples: [],
            actualHz: 12500,
            bytesPerSecond: 200000,
            activeBackend: { id: "near-dap", label: "Near-DAP" },
            telemetryMetrics: [{ id: "link", label: "Link", value: "SLE 4M", inline: true }],
            archive: { usedBytes: 1, maxBytes: 2, bytesPerSecond: 1, remainingSeconds: 300 }
        });
        assert.strictEqual(
            rate.textContent,
            "Near-DAP | 200.0kb/s | 12.5kHz",
            "rate bar shows only backend, kb/s and kHz above 10kHz"
        );
        graph.send({ type: "liveStatus", running: false, actualHz: 0, bytesPerSecond: 0 });
        assert.strictEqual(rate.textContent, "0.0kb/s | 0.0Hz", "stopped sampling shows no archive estimate");
        const liveNotice = () => doc.querySelector('#lwNotice [data-notice-id="live"]');
        const historyLimitedNotice = () => doc.querySelector('#lwNotice [data-notice-id="history-limited"]');
        graph.send({
            type: "liveError",
            message: "Sampling history reached its configured size limit",
            diagnostic: { code: "SAMPLING_ARCHIVE_FULL" }
        });
        graph.send({ type: "chartHistoryLimited" });
        assert.ok(liveNotice());
        assert.ok(historyLimitedNotice());
        graph.send({
            type: "archiveBudget",
            limitCleared: true,
            archive: {
                usedBytes: 100,
                maxBytes: 200,
                bytesPerSecond: null,
                remainingSeconds: null,
                limitReached: false
            }
        });
        assert.strictEqual(liveNotice(), null, "raising the limit clears the stale full-archive error");
        assert.strictEqual(historyLimitedNotice(), null, "clearing archive limit also clears history-limited notice");
        assert.strictEqual(archive(), null, "raising the limit while stopped clears the stale low-space warning");
        graph.send({ type: "chartHistoryLimited" });
        assert.ok(historyLimitedNotice());
        graph.window.clearHistory();
        assert.strictEqual(historyLimitedNotice(), null, "clearing history dismisses stale history-limited notice");
        graph.send({
            type: "liveError",
            message: "Probe disconnected",
            diagnostic: { code: "PROBE_DISCONNECTED" }
        });
        graph.send({
            type: "archiveBudget",
            limitCleared: true,
            archive: {
                usedBytes: 100,
                maxBytes: 400,
                bytesPerSecond: null,
                remainingSeconds: null,
                limitReached: false
            }
        });
        assert.ok(liveNotice(), "raising the limit keeps unrelated live errors visible");
        graph.assertHealthy();
    } finally {
        graph.close();
    }
    // Host samplingArchiveConfigurationChanged defaults to 4096 MiB and immediately syncs status to live panels and history.
    {
        let configuredMiB;
        const cfg = { get: (key, fallback) => (key === "samplingArchiveMaxMiB" ? configuredMiB : fallback) };
        const Provider = loadProvider({ workspace: { getConfiguration: () => cfg } });
        const p = Object.create(Provider.prototype);
        const sent = [];
        const progress = [];
        const archive = {
            dataPath: "/tmp/samples.bin",
            indexedBytes: 1024,
            writtenBytes: 1024,
            queuedBytes: 0,
            maxBytes: 1024 * 1024,
            limitReached: true,
            failed: null,
            setMaxBytes(bytes) {
                this.maxBytes = bytes;
                if (this.limitReached && this.writtenBytes + this.queuedBytes < this.maxBytes)
                    this.limitReached = false;
            }
        };
        p._samplingArchive = archive;
        p._chartHistory = { archiveProgress: (payload, immediate) => progress.push({ payload, immediate }) };
        p._livePanels = new Map([[1, { post: (m) => sent.push(m) }]]);
        p.samplingArchiveConfigurationChanged();
        assert.strictEqual(archive.maxBytes, 4096 * 1024 * 1024, "default archive limit is 4096 MiB");
        assert.strictEqual(archive.limitReached, false);
        assert.deepStrictEqual(progress, [
            { payload: { dataPath: "/tmp/samples.bin", bytes: 1024, limited: false }, immediate: true }
        ]);
        const msg = sent.at(-1);
        assert.strictEqual(msg.type, "archiveBudget");
        assert.strictEqual(msg.limitCleared, true);
        assert.strictEqual(msg.archive.maxBytes, 4096 * 1024 * 1024);
        assert.strictEqual(msg.archive.limitReached, false);

        configuredMiB = 8192;
        p.samplingArchiveConfigurationChanged();
        assert.strictEqual(archive.maxBytes, 8192 * 1024 * 1024);
        assert.strictEqual(progress.length, 1, "unchanged limitReached does not re-send archiveProgress");
        assert.strictEqual(sent.at(-1).limitCleared, false);
        assert.strictEqual(sent.at(-1).archive.maxBytes, 8192 * 1024 * 1024);
    }
    console.log("Unlimited sampling host and webview tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
