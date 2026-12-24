"use strict";
const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { loadProvider } = require("./helpers/load-provider");
const {
    configuredFrequencyHz,
    frequencyHzFromInterval,
    intervalMsFromHz,
    normalizeFrequencyHz
} = require("../src/samplingFrequency");

assert.strictEqual(intervalMsFromHz(30), 1000 / 30);
assert.strictEqual(intervalMsFromHz(180), 1000 / 180);
assert.strictEqual(intervalMsFromHz(190), 1000 / 190);
assert.strictEqual(intervalMsFromHz(200), 5);
assert.strictEqual(frequencyHzFromInterval(100), 10);
assert.strictEqual(normalizeFrequencyHz(500), 200);
assert.strictEqual(configuredFrequencyHz({ get: (_key, fallback) => fallback }), 30);
scenario("Ignore obsolete intervals and read the effective frequency", () => {
    const legacy = { sampleIntervalMs: 50 };
    const configuration = { get: (key, fallback) => legacy[key] ?? fallback };
    assert.strictEqual(configuredFrequencyHz(configuration), 30);
    legacy.sampleFrequencyHz = 60;
    assert.strictEqual(configuredFrequencyHz(configuration), 60);
});

(async () => {
    const settings = new Map();
    const targets = [];
    const config = {
        get: (key, fallback) => settings.get(key) ?? fallback,
        inspect: (key) => ({ workspaceValue: settings.get(key) }),
        update: async (key, value, target) => {
            settings.set(key, value);
            targets.push(target);
        }
    };
    const vscode = {
        ConfigurationTarget: { Workspace: 2 },
        workspace: { getConfiguration: () => config }
    };
    const { bindFrontendSettings, frontendConfiguration } = require("../src/services/frontendSettings");
    const values = new Map();
    const state = { get: (key) => values.get(key), update: async (key, value) => values.set(key, value) };
    bindFrontendSettings(vscode, state);
    await scenario(
        "Explicit false, zero and empty paths override private choices without settings writes",
        async () => {
            const { savePreference } = require("../src/services/frontendSettings");
            const front = frontendConfiguration(vscode);
            assert.equal(front.update, undefined);
            for (const [key, chosen, fixed] of [
                ["rtt.timestamps", true, false],
                ["samplingAdapterSpeedKhz", 4000, 0],
                ["openocdPath", "custom", ""]
            ]) {
                await savePreference(vscode, key, chosen);
                settings.set(key, fixed);
                assert.strictEqual(front.get(key), fixed);
                await assert.rejects(savePreference(vscode, key, chosen), { code: "SETTING_CONFLICT" });
                settings.delete(key);
                assert.strictEqual(front.get(key), chosen);
            }
            assert.deepStrictEqual(targets, []);
        }
    );
    const Provider = loadProvider(vscode);
    const provider = Object.create(Provider.prototype);
    const messages = [];
    const intervals = [];
    provider._sampling.frequencyHz = 30;
    provider._sampling.intervalMs = 1000 / 30;
    provider._sampling.session = { setIntervalMs: (interval) => intervals.push(interval) };
    provider._livePanels = new Map([[1, { post: (message) => messages.push(message) }]]);

    assert.strictEqual(await provider._sampling.saveFrequency(60), 60);
    assert.strictEqual(values.get("mcu.preference.sampleFrequencyHz"), 60);
    assert.deepStrictEqual(targets, []);
    assert.deepStrictEqual(intervals, [1000 / 60]);
    assert.strictEqual(messages.at(-1).frequencyHz, 60);
    assert.strictEqual(
        configuredFrequencyHz(frontendConfiguration(vscode)),
        60,
        "Reopening this workspace should restore the chosen rate"
    );

    provider._sampling.setIntervalMs(1000 / 60);
    assert.strictEqual(
        provider._sampling.frequencyHz,
        60,
        "Matching internal interval must preserve the requested rate"
    );
    await assert.rejects(provider._sampling.saveFrequency(0), { code: "INVALID_SAMPLE_FREQUENCY" });
    assert.strictEqual(values.get("mcu.preference.sampleFrequencyHz"), 60);
    settings.set("sampleFrequencyHz", 180);
    provider.samplingFrequencyConfigurationChanged();
    assert.strictEqual(provider._sampling.frequencyHz, 180);
    assert.strictEqual(provider._sampling.intervalMs, 1000 / 180);
    assert.strictEqual(intervals.at(-1), 1000 / 180);
    await assert.rejects(provider._sampling.saveFrequency(200), { code: "SETTING_CONFLICT" });
    assert.strictEqual(provider._sampling.frequencyHz, 180);
    settings.clear();
    provider.samplingFrequencyConfigurationChanged();
    assert.strictEqual(provider._sampling.frequencyHz, 60);
    let finishSave;
    state.update = () => new Promise((resolve) => (finishSave = resolve));
    const saving = provider._sampling.saveFrequency(200);
    assert.strictEqual(intervals.at(-1), 5, "apply the runtime rate before workspace persistence finishes");
    finishSave();
    await saving;

    await scenario(
        "Rates above 200 Hz persist in workspace preferences and clamp only on 200 Hz backends",
        async () => {
            const store = new Map();
            const probeState = {
                get: (key) => store.get(key),
                update: async (key, value) => store.set(key, value)
            };
            const highLimit = {
                minFrequencyHz: 0.1,
                maxFrequencyHz: 100000,
                minIntervalMs: 0.01,
                maxIntervalMs: 10000
            };
            const lowLimit = {
                minFrequencyHz: 0.1,
                maxFrequencyHz: 200,
                minIntervalMs: 5,
                maxIntervalMs: 10000
            };
            let activeLimits = highLimit;
            const localSettings = new Map();
            const localVscode = {
                ConfigurationTarget: { Workspace: 2 },
                workspace: {
                    getConfiguration: () => ({
                        get: (key, fallback) => localSettings.get(key) ?? fallback,
                        inspect: (key) => ({ workspaceValue: localSettings.get(key) }),
                        update: async (key, value) => localSettings.set(key, value)
                    })
                }
            };
            bindFrontendSettings(localVscode, probeState);
            const HighProvider = loadProvider(localVscode);
            const high = Object.create(HighProvider.prototype);
            const sentIntervals = [];
            high._backendRouter = { samplingLimits: () => activeLimits };
            high._sampling.session = { setIntervalMs: (interval) => sentIntervals.push(interval) };
            high._livePanels = new Map();

            assert.strictEqual(await high._sampling.saveFrequency(1250), 1250);
            assert.strictEqual(high._sampling.frequencyHz, 1250);
            assert.strictEqual(high._sampling.intervalMs, 0.8);
            assert.strictEqual(sentIntervals.at(-1), 0.8);
            assert.strictEqual(store.get("mcu.preference.sampleFrequencyHz"), 1250);
            assert.strictEqual(localSettings.size, 0, "workspace settings.json stays untouched");

            activeLimits = lowLimit;
            high.samplingFrequencyConfigurationChanged();
            assert.strictEqual(high._sampling.frequencyHz, 200);
            assert.strictEqual(high._sampling.intervalMs, 5);
            assert.strictEqual(store.get("mcu.preference.sampleFrequencyHz"), 1250);

            activeLimits = highLimit;
            high.samplingFrequencyConfigurationChanged();
            assert.strictEqual(high._sampling.frequencyHz, 1250);
            assert.strictEqual(high._sampling.intervalMs, 0.8);

            const { createLivePanelHandler } = require("../src/controllers/livePanelRoutes");
            const panelMessages = [];
            const readyHost = {
                _seriesStyleStore: { styles: {} },
                _chartBackgroundState: () => ({ type: "chartBackground" }),
                chartBackground: () => ({ ready: () => {} }),
                _sampling: {
                    unlimitedState: () => ({ type: "liveUnlimited", enabled: false }),
                    pointerState: () => ({ type: "pointerSampling", expandedOnly: true }),
                    samplingSpeedState: () => ({ type: "samplingSpeedConfig", limits: highLimit }),
                    frequencyHz: 1250,
                    intervalMs: 0.8,
                    session: null
                },
                _curveVisibility: () => [],
                _syncGraphTarget: () => {}
            };
            const handler = createLivePanelHandler(
                readyHost,
                { panelId: 1, watchKey: "k", post: (m) => panelMessages.push(m) },
                localVscode
            );
            await handler({ type: "ready", panelId: 1 });
            assert.deepStrictEqual(
                panelMessages.find((m) => m.type === "liveFrequency"),
                { type: "liveFrequency", frequencyHz: 1250, intervalMs: 0.8 }
            );
        }
    );
    console.log("Sampling frequency conversion and workspace persistence tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
