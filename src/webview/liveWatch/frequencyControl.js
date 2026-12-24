"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports)
        module.exports = factory(require("../pageZoom"), require("./samplingRateMotion"));
    else root.EmberProbeFrequencyControl = factory(root.EmberProbePageZoom, root.EmberProbeSamplingRateMotion);
})(globalThis, function (EmberProbePageZoom, EmberProbeSamplingRateMotion) {
    function create({ $, t, post, samplingSpeedControl, initialHz, onRateChange }) {
        // The input and slider update optimistically, before the host acknowledges the change.
        let confirmedHz = initialHz,
            confirmedUnlimited = false;
        var requestedFrequencyHz = initialHz;
        var unlimitedState = { enabled: false, active: false, limitedBy: null, suppressed: null };
        var frequencyPresets = [20, 50, 100, 200];
        var frequencySupportsUnlimited = true;
        const maxSliderNotch = () =>
            frequencySupportsUnlimited ? frequencyPresets.length : Math.max(0, frequencyPresets.length - 1);
        const isUnlimitedNotch = (index) => frequencySupportsUnlimited && index === frequencyPresets.length;
        function syncFrequencyLimits() {
            if (!samplingSpeedControl) return;
            frequencyPresets = samplingSpeedControl.frequencyPresets();
            frequencySupportsUnlimited = samplingSpeedControl.supportsUnlimited();
            if (!frequencySupportsUnlimited && unlimitedState.enabled)
                unlimitedState.enabled = unlimitedState.active = false;
        }
        var frequencyDrag = null;
        var frequencyMotion = { selected: false, started: 0, lastFrame: -Infinity, image: null, still: false };
        function renderUnlimited(syncInput) {
            // Native pointer tracking owns the range until release; telemetry must not touch its value or bounds.
            if (frequencyDrag) return;
            syncFrequencyLimits();
            var input = $("frequency"),
                slider = $("frequencyPreset"),
                field = $("frequencyField"),
                unlimited = frequencySupportsUnlimited && unlimitedState.enabled;
            if (syncInput === true || document.activeElement !== input)
                input.value = unlimited ? "-" : String(requestedFrequencyHz);
            var nearest = frequencyPresets.reduce(function (best, value, index) {
                return Math.abs(value - requestedFrequencyHz) < Math.abs(frequencyPresets[best] - requestedFrequencyHz)
                    ? index
                    : best;
            }, 0);
            var max = maxSliderNotch(),
                index = unlimited ? max : nearest;
            slider.max = String(max);
            slider.value = String(index);
            slider.setAttribute("aria-valuetext", unlimited ? t("lw.unlimited") : requestedFrequencyHz + " Hz");
            var ticks = $("frequencyTicks");
            if (ticks.children.length !== max + 1) {
                ticks.replaceChildren();
                for (var i = 0; i <= max; i++) {
                    var tick = document.createElement("i");
                    tick.style.setProperty("--stop", String(max > 0 ? i / max : 0));
                    ticks.appendChild(tick);
                }
            }
            Array.from(ticks.children).forEach(function (tick, i) {
                tick.title = isUnlimitedNotch(i) ? t("lw.unlimited") : frequencyPresets[i] + " Hz";
            });
            paintFrequencyPosition(index, false);
            $("frequencyToggle").setAttribute("aria-label", t("lw.frequencyPresets"));
            if (unlimited && unlimitedState.suppressed)
                field.title = t(
                    unlimitedState.suppressed === "runtime" ? "lw.runtimeSamplingLimit" : "lw.unlimitedSuppressed"
                );
            else if (unlimitedState.active && unlimitedState.limitedBy)
                field.title = `${t("lw.unlimitedTitle")} — ${t(
                    unlimitedState.limitedBy === "host" ? "lw.unlimitedByHost" : "lw.unlimitedByProbe"
                )}`;
            else field.title = unlimited ? t("lw.unlimitedTitle") : "";
        }
        function paintFrequencyPosition(position, preview) {
            var max = maxSliderNotch();
            position = Math.round(Math.min(max, Math.max(0, position)));
            var index = Math.round(position),
                unlimited = isUnlimitedNotch(index),
                track = $("frequencySlider");
            // The visible thumb and fill share the same coordinate and animation clock.
            track.style.setProperty("--frequency-position", String(max > 0 ? position / max : 0));
            Array.from($("frequencyTicks").children).forEach(function (tick, i) {
                tick.classList.toggle("selected", i <= position);
            });
            track.classList.toggle("is-unlimited", unlimited);
            if (frequencyMotion.selected !== unlimited) {
                frequencyMotion.selected = unlimited;
                frequencyMotion.started = performance.now();
                frequencyMotion.lastFrame = -Infinity;
                frequencyMotion.image = null;
            }
            if (preview) {
                $("frequency").value = unlimited ? "-" : String(frequencyPresets[index]);
                $("frequencyPreset").setAttribute(
                    "aria-valuetext",
                    unlimited ? t("lw.unlimited") : frequencyPresets[index] + " Hz"
                );
            }
        }
        function drawFrequencyMotion(now) {
            if ($("frequencyPopup").hidden || document.hidden) return;
            EmberProbeSamplingRateMotion.drawCanvas(
                $("frequencyMotion"),
                frequencyMotion,
                now,
                window.devicePixelRatio,
                window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
            );
        }
        function finishFrequencyDrag(commit) {
            if (!frequencyDrag) return;
            var position = frequencyDrag.position;
            frequencyDrag = null;
            $("frequencySlider").classList.remove("is-dragging");
            if (commit) {
                $("frequencyPreset").value = String(Math.round(position));
                selectFrequencyPreset();
            } else renderUnlimited(true);
        }
        const positionFrequencyPopup = () => EmberProbePageZoom.constrainPopup($("frequencyPopup"));

        function setFrequencyPopup(open, focusSlider) {
            $("frequencyPopup").hidden = !open;
            if (!open) finishFrequencyDrag(false);
            $("frequencyToggle").setAttribute("aria-expanded", String(open));
            if (open) positionFrequencyPopup();
            if (open && focusSlider) $("frequencyPreset").focus();
        }
        function selectFrequencyPreset() {
            var max = maxSliderNotch();
            var index = Math.round(Number($("frequencyPreset").value));
            if (!Number.isInteger(index) || index < 0 || index > max) return;
            if (isUnlimitedNotch(index)) {
                if (!unlimitedState.enabled) {
                    unlimitedState.enabled = true;
                    post({ type: "setUnlimitedSampling", enabled: true });
                }
                renderUnlimited(true);
            } else commitFrequency(frequencyPresets[index]);
        }
        function commitFrequency(value) {
            if (unlimitedState.enabled) {
                unlimitedState.enabled = false;
                unlimitedState.active = false;
                post({ type: "setUnlimitedSampling", enabled: false });
            }
            requestedFrequencyHz = value;
            renderUnlimited(true);
            post({ type: "setFrequency", frequencyHz: requestedFrequencyHz });
        }
        function applyUnlimitedStatus(m) {
            if (typeof m.unlimitedActive === "boolean") unlimitedState.active = m.unlimitedActive;
            if (m.limitedBy !== undefined) unlimitedState.limitedBy = m.limitedBy;
            if (m.unlimitedSuppressedReason !== undefined) unlimitedState.suppressed = m.unlimitedSuppressedReason;
            renderUnlimited();
        }
        function selectedFrequencyHz() {
            var value = Number($("frequency").value);
            if (!Number.isFinite(value) || value <= 0) value = requestedFrequencyHz;
            return samplingSpeedControl.clampFrequencyHz(value);
        }
        $("frequencyToggle").onclick = function () {
            setFrequencyPopup($("frequencyPopup").hidden, true);
        };
        $("frequencyPreset").oninput = function () {
            if (!frequencyDrag) return selectFrequencyPreset();
            frequencyDrag.position = Math.round(Number(this.value));
            this.value = String(frequencyDrag.position);
            paintFrequencyPosition(frequencyDrag.position, true);
        };
        $("frequencyPreset").addEventListener("pointerdown", function (e) {
            if (e.button !== 0 || e.isPrimary === false || frequencyDrag) return;
            frequencyDrag = { pointerId: e.pointerId, position: Number(this.value) };
            $("frequencySlider").classList.add("is-dragging");
        });
        document.addEventListener("pointerup", function (e) {
            if (frequencyDrag && e.pointerId === frequencyDrag.pointerId) finishFrequencyDrag(true);
        });
        document.addEventListener("pointercancel", function (e) {
            if (frequencyDrag && e.pointerId === frequencyDrag.pointerId) finishFrequencyDrag(false);
        });
        $("frequencyPreset").addEventListener("lostpointercapture", function (e) {
            if (frequencyDrag && e.pointerId === frequencyDrag.pointerId) finishFrequencyDrag(false);
        });
        $("frequencyPreset").addEventListener("keydown", function (e) {
            var max = maxSliderNotch();
            var index = Math.round(Number(this.value));
            if (e.key === "Home") index = 0;
            else if (e.key === "End") index = max;
            else if (["ArrowLeft", "ArrowDown", "PageDown"].includes(e.key)) index--;
            else if (["ArrowRight", "ArrowUp", "PageUp"].includes(e.key)) index++;
            else return;
            e.preventDefault();
            finishFrequencyDrag(false);
            this.value = String(Math.min(max, Math.max(0, index)));
            selectFrequencyPreset();
        });
        $("frequency").onchange = function () {
            if (this.value.trim() === "-" && unlimitedState.enabled) return;
            commitFrequency(selectedFrequencyHz());
        };
        $("frequency").onkeydown = function (e) {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") {
                e.preventDefault();
                this.onchange();
            } else if (e.key === "ArrowDown" && e.altKey) {
                e.preventDefault();
                setFrequencyPopup(true, true);
            }
        };
        $("frequencyPicker").addEventListener("keydown", function (e) {
            if (e.key !== "Escape" || $("frequencyPopup").hidden) return;
            e.preventDefault();
            e.stopPropagation();
            setFrequencyPopup(false);
            $("frequencyToggle").focus();
        });
        document.addEventListener("pointerdown", function (e) {
            if (!$("frequencyPicker").contains(e.target)) setFrequencyPopup(false);
        });
        $("frequencyPicker").addEventListener("focusout", function (e) {
            if (!$("frequencyPicker").contains(e.relatedTarget)) setFrequencyPopup(false);
        });
        window.addEventListener("resize", () => {
            if (!$("frequencyPopup").hidden) positionFrequencyPopup();
        });
        return {
            renderUnlimited,
            drawFrequencyMotion,
            applyUnlimitedStatus,
            get requestedHz() {
                return requestedFrequencyHz;
            },
            startFrequency() {
                var frequencyHz = selectedFrequencyHz();
                requestedFrequencyHz = frequencyHz;
                renderUnlimited(true);
                return frequencyHz;
            },
            liveUnlimited: function (m) {
                unlimitedState.enabled = m.enabled === true;
                if (confirmedUnlimited !== unlimitedState.enabled) {
                    confirmedUnlimited = unlimitedState.enabled;
                    onRateChange?.();
                }
                if (!unlimitedState.enabled) unlimitedState.active = false;
                renderUnlimited(true);
            },
            liveFrequency: function (m) {
                requestedFrequencyHz = m.frequencyHz;
                if (confirmedHz !== m.frequencyHz) {
                    confirmedHz = m.frequencyHz;
                    onRateChange?.();
                }
                renderUnlimited(true);
            }
        };
    }
    return { create };
});
