"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeSamplingSpeedControl = factory();
})(globalThis, function () {
    const MIN_KHZ = 1000;
    const MAX_KHZ = 50000;
    const STEP_KHZ = 1000;
    const DEFAULT_MANUAL_KHZ = 2000;
    const MIN_FREQUENCY_HZ = 0.1;
    const MAX_FREQUENCY_HZ = 200;
    const DEFAULT_XRDAP_MAX_ITEMS = 32;
    const ADAPTIVE_STATES = new Set(["tuned", "unchanged", "fallback"]);

    function hasStreamTelemetry(m) {
        return Boolean(
            m &&
            (m.xrdapDroppedFrames !== undefined ||
                m.xrdapSkippedTicks !== undefined ||
                m.xrdapFailedValues !== undefined ||
                m.xrdapRingBytes !== undefined ||
                m.xrdapMaxItems !== undefined ||
                m.xrdapOverflowCount !== undefined)
        );
    }

    function countXrDapWatchItems(watch) {
        if (!Array.isArray(watch) || !watch.length) return 0;
        const compositeParents = new Set();
        for (const item of watch) {
            if (item && (item.isComposite || item.compositeLayout) && item.name) compositeParents.add(item.name);
        }
        let count = 0;
        for (const item of watch) {
            if (!item || item.runtimeLayout || item.runtimeExpanded || item.runtimeSeparateRead) continue;
            if (item.parentName && compositeParents.has(item.parentName)) continue;
            count++;
        }
        return count;
    }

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

    // Incremental chartValues omit the sampling plan. Keep only tooltip fields,
    // never the previous formatted text, sample arrays or full status messages.
    const RATE_FIELDS = [
        "effectiveIntervalMs",
        "frequencyHz",
        "p95DurationMs",
        "limitedBy",
        "hostHoldMs",
        "pauseReason",
        "missedDeadlines",
        "hostLoopDelayMs",
        "backlogBatches",
        "backlogAgeMs",
        "droppedBatches",
        "adapterSpeedKhz",
        "activeBackend",
        "telemetryMetrics",
        "targetIntervalMs",
        "xrdapDroppedFrames",
        "xrdapSkippedTicks",
        "xrdapFailedValues",
        "xrdapBacklogBytes",
        "xrdapRingBytes",
        "xrdapMaxItems",
        "xrdapOverflowCount"
    ];

    function rateTitle(m, requestedFrequencyHz) {
        let title = "";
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
            if (m.activeBackend?.label && m.activeBackend.showBadge !== false)
                extras.push("Backend: " + m.activeBackend.label);
            const hasGenericMetrics = Array.isArray(m.telemetryMetrics) && m.telemetryMetrics.length > 0;
            if (hasGenericMetrics) {
                for (const metric of m.telemetryMetrics) {
                    if (metric && metric.label && metric.value !== undefined)
                        extras.push(metric.label + ": " + metric.value);
                }
            }
            if (!hasGenericMetrics && hasStreamTelemetry(m)) {
                if (!m.activeBackend?.label) extras.push("Backend: XR-DAP");
                if (Number.isFinite(m.targetIntervalMs) && m.targetIntervalMs > 0)
                    extras.push("Period: " + Math.round(m.targetIntervalMs * 1000) + "us");
                extras.push(
                    "XR-DAP dropped: " +
                        (m.xrdapDroppedFrames || 0) +
                        " | skipped: " +
                        (m.xrdapSkippedTicks || 0) +
                        " | fail: " +
                        (m.xrdapFailedValues || 0)
                );
                if (Number.isFinite(m.xrdapRingBytes) && m.xrdapRingBytes > 0)
                    extras.push("Ring: " + (m.xrdapBacklogBytes || 0) + "/" + m.xrdapRingBytes + "B");
            }
            if (extras.length) title += " | " + extras.join(" | ");
        }
        return title;
    }

    // Aggregate on message receipt only. No recurring work or extra history requests.
    function createRefreshStats(t, clock = performance) {
        let start, summary;
        const stats = {
            reset() {
                start = clock.now();
                summary = "";
                stats.messages = stats.values = stats.details = stats.fft = 0;
                stats.valueDelay = stats.fftDelay = stats.roundTrip = stats.lag = 0;
            },
            title() {
                const elapsed = clock.now() - start;
                if (elapsed < 1000) return summary;
                const hz = (count) => Math.round((count * 1000) / elapsed);
                const values = t("lw.refreshStats", {
                    messages: hz(stats.messages),
                    values: hz(stats.values),
                    details: hz(stats.details),
                    delay: Math.round(stats.valueDelay)
                });
                const fft = stats.fft
                    ? t("lw.fftStats", {
                          rate: hz(stats.fft),
                          delay: Math.round(stats.fftDelay),
                          roundTrip: Math.round(stats.roundTrip),
                          lag: Math.round(stats.lag)
                      })
                    : "";
                stats.reset();
                summary = "\n" + values + (fft ? "\n" + fft : "");
                return summary;
            }
        };
        stats.reset();
        return stats;
    }

    function create({ document, post, t, noticeArea, formatElapsed }) {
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
            streamTelemetryActive: false,
            xrdapAvailable: false,
            xrdapMaxItems: DEFAULT_XRDAP_MAX_ITEMS,
            xrdapOverflowCount: 0,
            xrdapWatchCount: 0,
            xrdapNoticeMax: 0,
            activeBackend: null,
            rate: {},
            bytesPerSecond: 0,
            archiveBudget: null,
            archiveWarned: 0,
            watchLimitNotice: null,
            watchLimitNoticeKey: "",
            limits: {
                minClockKhz: MIN_KHZ,
                maxClockKhz: MAX_KHZ,
                clockStepKhz: STEP_KHZ,
                minFrequencyHz: MIN_FREQUENCY_HZ,
                maxFrequencyHz: MAX_FREQUENCY_HZ,
                supportsAdaptiveClock: true,
                supportsUnlimited: true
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
                supportsAdaptiveClock: raw.supportsAdaptiveClock !== false,
                supportsUnlimited: raw.supportsUnlimited !== false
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

        const initialMaxFrequencyHz = Number(frequencyInput?.getAttribute?.("max") ?? frequencyInput?.max);
        if (Number.isFinite(initialMaxFrequencyHz) && initialMaxFrequencyHz >= MIN_FREQUENCY_HZ) {
            applyLimits({ maxFrequencyHz: initialMaxFrequencyHz });
        }

        function resolveAdaptiveDisplayKhz() {
            if (state.adapterSpeedKhz > 0) return state.adapterSpeedKhz;
            // XR-DAP reports the live clock in every status but has no tuned/fallback adaptive state.
            if (Number.isFinite(state.effectiveKhz) && state.effectiveKhz > 0) return state.effectiveKhz;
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

        function syncXrDapNotice() {
            const area = noticeArea?.("sideNotice");
            if (!area) return;
            const relevant = state.streamTelemetryActive || state.xrdapAvailable;
            const max = state.xrdapMaxItems || DEFAULT_XRDAP_MAX_ITEMS;
            const exceeded =
                relevant &&
                ((state.streamTelemetryActive && state.xrdapOverflowCount > 0) || state.xrdapWatchCount > max);
            const nextKey = exceeded ? max : 0;
            if (nextKey !== state.xrdapNoticeMax) {
                state.xrdapNoticeMax = nextKey;
                if (exceeded) {
                    area.set("xrdap-limit", {
                        level: "warning",
                        text: { key: "lw.xrdapItemLimit", params: { max } },
                        compact: true,
                        dismissible: false
                    });
                } else {
                    area.clear("xrdap-limit");
                }
            }
            const generic = state.watchLimitNotice;
            const genericMax = Number.isInteger(generic?.maxItems) && generic.maxItems > 0 ? generic.maxItems : 0;
            const genericExceeded =
                Boolean(generic && genericMax > 0) &&
                ((Number.isInteger(generic.overflowCount) && generic.overflowCount > 0) ||
                    state.xrdapWatchCount > genericMax);
            const genericKey = genericExceeded ? `${generic.key || ""}:${genericMax}` : "";
            if (genericKey !== state.watchLimitNoticeKey) {
                state.watchLimitNoticeKey = genericKey;
                if (genericExceeded) {
                    area.set("backend-watch-limit", {
                        level: "warning",
                        text: generic.key
                            ? { key: generic.key, params: generic.params || { max: genericMax } }
                            : generic.message || { key: "lw.xrdapItemLimit", params: { max: genericMax } },
                        compact: true,
                        dismissible: false
                    });
                } else {
                    area.clear("backend-watch-limit");
                }
            }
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
                if (m.xrdapAvailable !== undefined) {
                    state.xrdapAvailable = Boolean(m.xrdapAvailable);
                } else if (
                    m.running === false ||
                    m.backend !== undefined ||
                    m.backendId !== undefined ||
                    m.activeBackend !== undefined
                ) {
                    state.xrdapAvailable = false;
                }
                if (m.activeBackend && typeof m.activeBackend === "object") {
                    state.activeBackend = m.activeBackend;
                } else if (m.running === false) {
                    state.activeBackend = null;
                }
                if (m.running === false) state.rate = {};
                if (m.watchLimitNotice && typeof m.watchLimitNotice === "object") {
                    state.watchLimitNotice = m.watchLimitNotice;
                } else if (m.running === false || m.watchLimitNotice === null) {
                    state.watchLimitNotice = null;
                }
                if (hasStreamTelemetry(m)) {
                    state.streamTelemetryActive = true;
                    if (Number.isInteger(m.xrdapMaxItems) && m.xrdapMaxItems > 0) state.xrdapMaxItems = m.xrdapMaxItems;
                    if (Number.isInteger(m.xrdapOverflowCount) && m.xrdapOverflowCount >= 0)
                        state.xrdapOverflowCount = m.xrdapOverflowCount;
                } else if (m.running === false || m.backend !== undefined || m.activeBackend !== undefined) {
                    state.streamTelemetryActive = false;
                    state.xrdapOverflowCount = 0;
                    state.xrdapMaxItems = DEFAULT_XRDAP_MAX_ITEMS;
                }
                if (state.locked) state.previewKhz = null;
                syncXrDapNotice();
                render();
            },
            setWatchItems(watch) {
                state.xrdapWatchCount = countXrDapWatchItems(watch);
                syncXrDapNotice();
            },
            formatRateText(hz, bytesPerSecond, running) {
                const safeHz = Number.isFinite(hz) ? Math.max(0, hz) : 0;
                const safeBytes = Number.isFinite(bytesPerSecond) ? Math.max(0, bytesPerSecond) : 0;
                const freqText = safeHz > 10000 ? (safeHz / 1000).toFixed(1) + "kHz" : safeHz.toFixed(1) + "Hz";
                const activeLabel =
                    state.activeBackend && state.activeBackend.showBadge !== false
                        ? state.activeBackend.label || state.activeBackend.id || ""
                        : "";
                const backendLabel = activeLabel || (state.streamTelemetryActive ? "XR-DAP" : "");
                const prefix = running && backendLabel ? backendLabel + " | " : "";
                return prefix + (safeBytes / 1000).toFixed(1) + "kb/s | " + freqText;
            },
            archiveBudget() {
                return state.archiveBudget;
            },
            archiveRemainingSeconds(running) {
                const seconds = state.archiveBudget && state.archiveBudget.remainingSeconds;
                return running && typeof seconds === "number" && Number.isFinite(seconds) ? Math.max(0, seconds) : null;
            },
            applyArchiveBudget(budget, running, resetWarning) {
                if (!budget || typeof budget !== "object") return false;
                const previous = state.archiveBudget;
                const changed =
                    !previous || previous.usedBytes !== budget.usedBytes || previous.maxBytes !== budget.maxBytes;
                state.archiveBudget = budget;
                const area = noticeArea?.("lwNotice");
                const clearNotice = () => area?.clear("archive");
                const seconds = budget.remainingSeconds;
                const remaining =
                    running && typeof seconds === "number" && Number.isFinite(seconds) ? Math.max(0, seconds) : null;
                if (remaining === null) {
                    if (resetWarning && budget.limitReached === false) {
                        state.archiveWarned = 0;
                        clearNotice();
                    }
                    return changed;
                }
                const level = remaining <= 60 ? 2 : remaining <= 600 ? 1 : 0;
                const warn = () =>
                    area?.set("archive", {
                        level: "warning",
                        text: { key: "lw.archiveLow", params: { time: formatElapsed(remaining * 1000) } }
                    });
                if (resetWarning) {
                    state.archiveWarned = level;
                    level > 0 ? warn() : clearNotice();
                    return changed;
                }
                if (level > state.archiveWarned) {
                    state.archiveWarned = level;
                    warn();
                } else if (remaining > 900) {
                    state.archiveWarned = 0;
                    clearNotice();
                }
                return changed;
            },
            formatRateTitle(m, requestedFrequencyHz, remainingSeconds) {
                if (m.effectiveIntervalMs !== undefined) state.rate = {};
                for (const field of RATE_FIELDS) {
                    if (m[field] !== undefined) state.rate[field] = m[field];
                }
                const base = rateTitle(state.rate, requestedFrequencyHz);
                if (
                    typeof remainingSeconds !== "number" ||
                    !Number.isFinite(remainingSeconds) ||
                    remainingSeconds >= 3600
                )
                    return base;
                const formatted =
                    typeof formatElapsed === "function"
                        ? formatElapsed(remainingSeconds * 1000)
                        : `${Math.round(remainingSeconds)}s`;
                const archiveText = t("lw.archiveRemaining", { time: formatted });
                return base ? base + " | " + archiveText : archiveText;
            },
            resetRate() {
                state.bytesPerSecond = 0;
                const rate = document.getElementById("rate");
                rate.textContent = this.formatRateText(0, 0, false);
                rate.title = "";
            },
            updateRate(m, requestedFrequencyHz, running, refresh) {
                if (!running) {
                    if (m.running === false) this.resetRate();
                    return;
                }
                if (m.type === "chartValues" || m.type === "liveCompositeSample") refresh.messages++;
                const rate = document.getElementById("rate");
                if (Number.isFinite(m.actualHz)) {
                    if (Number.isFinite(m.bytesPerSecond)) state.bytesPerSecond = m.bytesPerSecond;
                    const text = this.formatRateText(m.actualHz, state.bytesPerSecond, running);
                    if (rate.textContent !== text) rate.textContent = text;
                }
                const seconds = this.archiveRemainingSeconds(running);
                const title = this.formatRateTitle(m, requestedFrequencyHz, seconds) + refresh.title();
                if (rate.title !== title) rate.title = title;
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
            supportsUnlimited() {
                return state.limits.supportsUnlimited !== false;
            },
            frequencyPresets() {
                const { minFrequencyHz: minHz, maxFrequencyHz: maxHz } = state.limits;
                const base = maxHz > 200 ? [20, 100, 500, 2000, Math.min(10000, maxHz)] : [20, 50, 100, 200];
                const out = [];
                for (const raw of base) {
                    const v = Math.min(maxHz, Math.max(minHz, raw));
                    if (!out.length || out[out.length - 1] !== v) out.push(v);
                }
                return out.length ? out : [20, 50, 100, 200];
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

    return {
        MIN_KHZ,
        MAX_KHZ,
        STEP_KHZ,
        DEFAULT_MANUAL_KHZ,
        clampDisplayKhz,
        snapManualKhz,
        rateTitle,
        createRefreshStats,
        create
    };
});
