"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeSamplingSpeedControl = factory();
})(globalThis, function () {
    const MIN_KHZ = 1000;
    const MAX_KHZ = 20000;
    const STEP_KHZ = 1000;
    const DEFAULT_MANUAL_KHZ = 2000;
    const MIN_FREQUENCY_HZ = 0.1;
    const MAX_FREQUENCY_HZ = 200;
    const ADAPTIVE_STATES = new Set(["tuned", "unchanged", "fallback"]);

    function resolveClockBounds(limits) {
        const minKhz = Number.isFinite(limits?.minClockKhz) && limits.minClockKhz > 0 ? limits.minClockKhz : MIN_KHZ;
        const maxKhz =
            Number.isFinite(limits?.maxClockKhz) && limits.maxClockKhz >= minKhz ? limits.maxClockKhz : MAX_KHZ;
        const stepKhz =
            Number.isFinite(limits?.clockStepKhz) && limits.clockStepKhz > 0 ? limits.clockStepKhz : STEP_KHZ;
        return { minKhz, maxKhz, stepKhz };
    }

    function clampDisplayKhz(value, limits) {
        const { minKhz, maxKhz } = resolveClockBounds(limits);
        const num = Number(value);
        if (!Number.isFinite(num) || num <= 0) return Math.min(maxKhz, Math.max(minKhz, DEFAULT_MANUAL_KHZ));
        return Math.min(maxKhz, Math.max(minKhz, num));
    }

    function snapManualKhz(value, limits) {
        const { stepKhz } = resolveClockBounds(limits);
        const clamped = clampDisplayKhz(value, limits);
        return Math.round(clamped / stepKhz) * stepKhz;
    }

    function rateTitle(m, requestedFrequencyHz, previousTitle) {
        let title = previousTitle || "";
        if (m.effectiveIntervalMs === 0) {
            title = [
                "Target: unlimited",
                "P95: " + (m.p95DurationMs || 0) + "ms",
                "Limited by: " + (m.limitedBy || "-"),
                "Host hold: " + (m.hostHoldMs || 0) + "ms" + (m.pauseReason ? " | Paused: " + m.pauseReason : "")
            ].join(" | ");
        } else if (m.effectiveIntervalMs !== undefined) {
            const targetHz = m.frequencyHz || requestedFrequencyHz;
            title = [
                "Target: " + targetHz + " Hz",
                "Effective: " +
                    (1000 / m.effectiveIntervalMs).toFixed(1) +
                    " Hz (" +
                    Number(m.effectiveIntervalMs.toFixed(3)) +
                    " ms)",
                "P95: " + (m.p95DurationMs || 0) + "ms",
                "Missed: " + (m.missedDeadlines || 0) + (m.pauseReason ? " | Paused: " + m.pauseReason : "")
            ].join(" | ");
        }
        if (title) {
            const extras = [];
            if (m.hostLoopDelayMs !== undefined)
                extras.push(
                    "Host stall: " +
                        (m.hostLoopDelayMs || 0) +
                        "ms | Backlog: " +
                        (m.backlogBatches || 0) +
                        " (" +
                        (m.backlogAgeMs || 0) +
                        "ms) | Dropped: " +
                        (m.droppedBatches || 0)
                );
            if (Number.isFinite(m.adapterSpeedKhz) && m.adapterSpeedKhz > 0)
                extras.push("SWD: " + m.adapterSpeedKhz + " kHz");
            if (m.activeBackend?.label && m.activeBackend.id !== "openocd")
                extras.push("Backend: " + m.activeBackend.label);
            if (Array.isArray(m.telemetryMetrics)) {
                for (const metric of m.telemetryMetrics) {
                    if (metric && metric.label && metric.value !== undefined)
                        extras.push(metric.label + ": " + metric.value);
                }
            }
            if (extras.length) title += " | " + extras.join(" | ");
        }
        return title;
    }

    function create({ document, post, t }) {
        const option = document.getElementById("samplingClockOption");
        const autoSwitch = document.getElementById("samplingClockAuto");
        const slider = document.getElementById("samplingClockSlider");
        const valueLabel = document.getElementById("samplingClockValue");
        const frequencyInput = document.getElementById("frequency");
        const state = {
            adaptive: true,
            fixedClock: false,
            samplingAdapterSpeedKhz: 0,
            adapterSpeedKhz: 0,
            adaptiveEffectiveKhz: null,
            manualSpeedKhz: DEFAULT_MANUAL_KHZ,
            effectiveKhz: null,
            locked: false,
            previewKhz: null,
            limits: {
                minClockKhz: MIN_KHZ,
                maxClockKhz: MAX_KHZ,
                clockStepKhz: STEP_KHZ,
                minFrequencyHz: MIN_FREQUENCY_HZ,
                maxFrequencyHz: MAX_FREQUENCY_HZ,
                supportsAdaptiveClock: true
            }
        };

        function applyLimits(raw) {
            if (!raw || typeof raw !== "object") return;
            const bounds = resolveClockBounds(raw);
            state.limits = {
                minClockKhz: bounds.minKhz,
                maxClockKhz: bounds.maxKhz,
                clockStepKhz: bounds.stepKhz,
                minFrequencyHz:
                    Number.isFinite(raw.minFrequencyHz) && raw.minFrequencyHz > 0
                        ? raw.minFrequencyHz
                        : MIN_FREQUENCY_HZ,
                maxFrequencyHz:
                    Number.isFinite(raw.maxFrequencyHz) && raw.maxFrequencyHz >= MIN_FREQUENCY_HZ
                        ? raw.maxFrequencyHz
                        : MAX_FREQUENCY_HZ,
                supportsAdaptiveClock: raw.supportsAdaptiveClock !== false
            };
            if (slider) {
                slider.min = String(state.limits.minClockKhz);
                slider.max = String(state.limits.maxClockKhz);
                slider.step = String(state.limits.clockStepKhz);
            }
            if (frequencyInput) {
                frequencyInput.min = String(state.limits.minFrequencyHz);
                frequencyInput.max = String(state.limits.maxFrequencyHz);
            }
        }

        function resolveAdaptiveDisplayKhz() {
            if (state.adapterSpeedKhz > 0) return state.adapterSpeedKhz;
            if (Number.isFinite(state.adaptiveEffectiveKhz) && state.adaptiveEffectiveKhz > 0)
                return state.adaptiveEffectiveKhz;
            return null;
        }

        function resolveManualDisplayKhz() {
            if (state.previewKhz !== null) return state.previewKhz;
            if (state.fixedClock && state.locked && state.effectiveKhz > 0) return state.effectiveKhz;
            if (state.samplingAdapterSpeedKhz > 0) return state.samplingAdapterSpeedKhz;
            return state.manualSpeedKhz || DEFAULT_MANUAL_KHZ;
        }

        function usesAdaptiveClock() {
            return state.limits.supportsAdaptiveClock && state.adaptive;
        }

        function render() {
            if (!option || !autoSwitch || !slider || !valueLabel) return;
            const adaptive = usesAdaptiveClock();
            autoSwitch.checked = adaptive;
            autoSwitch.disabled = state.locked || !state.limits.supportsAdaptiveClock;
            slider.disabled = state.locked || adaptive;
            option.classList.toggle("is-locked", state.locked);
            option.classList.toggle("is-auto", adaptive);

            const displayKhz = adaptive ? resolveAdaptiveDisplayKhz() : resolveManualDisplayKhz();
            slider.value = String(snapManualKhz(displayKhz ?? state.manualSpeedKhz, state.limits));
            const text = displayKhz === null ? t("lw.samplingClockPending") : `${Math.round(displayKhz) / 1000} MHz`;
            valueLabel.textContent = text;
            slider.setAttribute("aria-valuetext", text);
        }

        if (autoSwitch && slider) {
            autoSwitch.onchange = function () {
                if (state.locked || !state.limits.supportsAdaptiveClock) {
                    render();
                    return;
                }
                const nextAdaptive = Boolean(this.checked);
                state.adaptive = nextAdaptive;
                state.previewKhz = null;
                let commitKhz;
                if (!nextAdaptive) {
                    const base = resolveAdaptiveDisplayKhz() ?? state.manualSpeedKhz;
                    commitKhz = snapManualKhz(base, state.limits);
                    state.samplingAdapterSpeedKhz = commitKhz;
                    state.manualSpeedKhz = commitKhz;
                } else {
                    state.samplingAdapterSpeedKhz = 0;
                }
                render();
                post(
                    nextAdaptive
                        ? { type: "setSamplingSpeed", adaptive: true }
                        : { type: "setSamplingSpeed", adaptive: false, speedKhz: commitKhz }
                );
            };

            slider.oninput = function () {
                if (state.locked || usesAdaptiveClock()) {
                    render();
                    return;
                }
                state.previewKhz = snapManualKhz(this.value, state.limits);
                render();
            };

            slider.onchange = function () {
                if (state.locked || usesAdaptiveClock()) {
                    state.previewKhz = null;
                    render();
                    return;
                }
                const khz = snapManualKhz(this.value, state.limits);
                state.previewKhz = null;
                state.adaptive = false;
                state.manualSpeedKhz = khz;
                state.samplingAdapterSpeedKhz = khz;
                render();
                post({ type: "setSamplingSpeed", adaptive: false, speedKhz: khz });
            };
        }

        return {
            receiveConfig(m) {
                if (!m || typeof m !== "object") return;
                if (m.limits) applyLimits(m.limits);
                if (typeof m.adaptive === "boolean") state.adaptive = m.adaptive;
                if (typeof m.fixedClock === "boolean") state.fixedClock = m.fixedClock;
                if (Number.isFinite(m.samplingAdapterSpeedKhz) && m.samplingAdapterSpeedKhz >= 0)
                    state.samplingAdapterSpeedKhz = m.samplingAdapterSpeedKhz;
                if (Number.isFinite(m.adapterSpeedKhz) && m.adapterSpeedKhz >= 0)
                    state.adapterSpeedKhz = m.adapterSpeedKhz;
                if (m.adaptiveEffectiveKhz === null) state.adaptiveEffectiveKhz = null;
                else if (Number.isFinite(m.adaptiveEffectiveKhz) && m.adaptiveEffectiveKhz > 0)
                    state.adaptiveEffectiveKhz = m.adaptiveEffectiveKhz;
                if (Number.isFinite(m.manualSpeedKhz) && m.manualSpeedKhz > 0)
                    state.manualSpeedKhz = snapManualKhz(m.manualSpeedKhz, state.limits);
                if (m.effectiveKhz === null) state.effectiveKhz = null;
                else if (Number.isFinite(m.effectiveKhz) && m.effectiveKhz > 0) state.effectiveKhz = m.effectiveKhz;
                if (typeof m.locked === "boolean") state.locked = m.locked;
                if (state.locked || usesAdaptiveClock()) state.previewKhz = null;
                render();
            },
            receiveStatus(m, flags) {
                if (!m || typeof m !== "object") return;
                if (m.limits) applyLimits(m.limits);
                const transitional = m.mode === "disconnecting" || m.mode === "exit-unconfirmed";
                if (flags && (typeof flags.running === "boolean" || typeof flags.starting === "boolean")) {
                    state.locked = Boolean(flags.running || flags.starting || transitional);
                } else if (typeof m.running === "boolean" || typeof m.starting === "boolean" || transitional) {
                    state.locked = Boolean(m.running || m.starting || transitional);
                }
                const adaptiveInfo = m.adaptiveSpeed;
                if (usesAdaptiveClock() && adaptiveInfo) {
                    if (
                        ADAPTIVE_STATES.has(adaptiveInfo.state) &&
                        Number.isFinite(adaptiveInfo.effectiveKhz) &&
                        adaptiveInfo.effectiveKhz > 0
                    ) {
                        state.adaptiveEffectiveKhz = adaptiveInfo.effectiveKhz;
                    } else if (["pending", "ineligible", "failed", "disabled"].includes(adaptiveInfo.state)) {
                        state.adaptiveEffectiveKhz = null;
                    }
                }
                const linkKhz = state.fixedClock ? m.linkSpeedKhz : m.adapterSpeedKhz;
                if (Number.isFinite(linkKhz) && linkKhz > 0) {
                    state.effectiveKhz = linkKhz;
                } else if (m.running === false) {
                    state.effectiveKhz = null;
                }
                if (state.locked) state.previewKhz = null;
                render();
            },
            setRunning(running, starting) {
                state.locked = Boolean(running || starting);
                if (state.locked) state.previewKhz = null;
                render();
            },
            minFrequencyHz() {
                return state.limits.minFrequencyHz;
            },
            maxFrequencyHz() {
                return state.limits.maxFrequencyHz;
            },
            clampFrequencyHz(value) {
                return Math.min(
                    state.limits.maxFrequencyHz,
                    Math.max(state.limits.minFrequencyHz, Math.round(value * 10) / 10)
                );
            },
            render
        };
    }

    return { MIN_KHZ, MAX_KHZ, STEP_KHZ, DEFAULT_MANUAL_KHZ, clampDisplayKhz, snapManualKhz, rateTitle, create };
});
