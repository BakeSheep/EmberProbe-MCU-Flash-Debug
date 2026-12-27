"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory(require("./chartPrimitives"));
    else root.EmberProbeChartViewportController = factory(root.EmberProbeChartPrimitives);
})(globalThis, function (primitives) {
    function create(env) {
        const {
            canvas,
            stage,
            chartState: c,
            state,
            VP,
            clock,
            point,
            region,
            settle,
            custom,
            follow,
            minimumXSpan
        } = env;
        const copy = (range) => range && { ...range };
        const dirty = () => {
            c.fastDirty = state.dirty = true;
        };
        const view = env.window || globalThis;
        const doc = env.document || view.document;
        let cachedCanvas = { w: 0, h: 0 };
        let cachedTheme = null;
        function invalidateCanvas() {
            cachedCanvas.w = cachedCanvas.h = 0;
        }
        function invalidateTheme() {
            cachedTheme = null;
        }
        function canvasSize() {
            if (!cachedCanvas.w || !cachedCanvas.h) {
                cachedCanvas.w = canvas.clientWidth;
                cachedCanvas.h = canvas.clientHeight;
            }
            return cachedCanvas;
        }
        function themeStyle() {
            const key = primitives.themeKey(doc);
            if (cachedTheme?.key !== key) cachedTheme = primitives.readThemeStyle(doc, view, key);
            return cachedTheme;
        }
        // A frozen chart may have painted once with fallback glyph metrics.
        doc?.fonts?.ready?.then(() => {
            state.dirty = true;
        });
        if (view.ResizeObserver) {
            const resizeObserver = new view.ResizeObserver(() => {
                invalidateCanvas();
                state.dirty = true;
            });
            if (env.wrap) resizeObserver.observe(env.wrap);
            resizeObserver.observe(canvas);
        }
        if (view.MutationObserver && doc?.body) {
            // VS Code updates body classes when its theme changes. Repaint frozen charts too.
            new view.MutationObserver(() => {
                invalidateTheme();
                state.dirty = true;
            }).observe(doc.body, { attributes: true, attributeFilter: ["class", "style"] });
        }
        function reset() {
            c.viewHistory = [];
            c.lastWheel = -Infinity;
            c.fitHold = null;
            c.yFitMotion = null;
            c.fitRequested = false;
            c.resyncFollow = false;
            c.suppressClickUntil = 0;
        }
        reset();
        function snapshot() {
            return {
                x: copy(c.x),
                y: copy(c.y),
                autoY: c.autoY,
                fitMode: c.fitMode,
                follow: c.follow,
                startPinned: c.startPinned,
                axisOrigin: c.axisOrigin,
                window: env.getWindow()
            };
        }
        function remember(view = snapshot()) {
            if (!VP.validRange(view.x) || !VP.validRange(view.y)) return;
            c.viewHistory.push(view);
            if (c.viewHistory.length > 20) c.viewHistory.shift();
            c.lastWheel = -Infinity;
        }
        function undo() {
            if (c.drag || c.endpointDrag || c.timelineDrag) return;
            const view = c.viewHistory.pop();
            if (!view) return;
            settle();
            c.x = VP.clamp(view.x, c.bounds, minimumXSpan());
            c.y = copy(view.y);
            c.autoY = view.autoY;
            c.fitMode = view.fitMode;
            c.axisOrigin = view.axisOrigin;
            c.follow = view.follow;
            c.startPinned = view.startPinned;
            if (c.follow && c.bounds)
                c.x = c.startPinned ? copy(c.bounds) : VP.followEnd(c.x, null, c.bounds, minimumXSpan());
            c.fitHold = null;
            c.yFitMotion = null;
            c.fitRequested = false;
            c.lastWheel = -Infinity;
            env.setWindow(view.window);
            env.saveUi();
            dirty();
        }
        function fit(mode, automatic) {
            if (!["center", "fill"].includes(mode) || !c.rangeStats || !Number.isFinite(c.rangeStats.vMin)) return;
            remember();
            c.fitMode = mode;
            c.autoY = automatic;
            c.fitRequested = true;
            c.fitHold = null;
            dirty();
        }
        function holdAxes() {
            env.resetFollowClock();
            c.heldFitX = copy(c.x);
            c.fitHold = null;
            c.yFitMotion = null;
            dirty();
        }
        function acquisitionChanged(running, suspended) {
            const wasStopped = !!c.acquisitionStopped;
            c.acquisitionStopped = !running;
            if (!running) holdAxes();
            else if (!suspended) {
                c.heldFitX = null;
                if (wasStopped) c.resyncFollow = true;
            }
        }
        function commitFollow(bounds, span, key, now) {
            c.followClock = VP.commitFollowClock(c.followClock, bounds, c.x.max, span, key, now, c.resyncFollow);
            c.resyncFollow = false;
        }
        function linkLost(message, isRunning) {
            return (
                isRunning &&
                (message?.recoveringSampling === true ||
                    message?.mode === "debug-running-degraded" ||
                    message?.mode === "debug-server-exited")
            );
        }
        function acquisitionStatus(wasRunning, message, suspended) {
            const nextRunning = typeof message?.running === "boolean" ? message.running : !!wasRunning;
            const prevActive = !!wasRunning && !c.connectionLost;
            const nextLost = linkLost(message, nextRunning);
            const nextActive = nextRunning && !nextLost;
            c.connectionLost = nextLost;
            if (prevActive !== nextActive) {
                acquisitionChanged(nextActive, suspended);
                return true;
            }
            return false;
        }
        function syncBounds(next, suspended, smooth) {
            const previous = c.bounds;
            c.bounds = next;
            if (!c.x) return env.applyWindowPreset(env.getWindow().preset);
            if (suspended || c.acquisitionStopped || (previous?.min === next.min && previous.max === next.max)) return;
            if (!c.follow) {
                c.x = VP.clamp(c.x, next, minimumXSpan());
                return;
            }
            // Smooth following lets the display clock advance X after a detail commit.
            if (smooth && c.followClock) return;
            const view = env.getWindow();
            if (c.endpointDrag) c.x = VP.updateEndpoint(c.x, "max", next.max, next, minimumXSpan());
            else if (view.value !== "custom") env.applyWindowPreset(view.preset);
            else if (c.startPinned) c.x = copy(next);
            else c.x = VP.followEnd(c.x, previous, next, minimumXSpan());
        }
        function cursor(area) {
            c.hoverAxis = area === "x" || area === "y" ? area : null;
            canvas.style.cursor =
                area === "plot" ? "crosshair" : area === "x" ? "ew-resize" : area === "y" ? "ns-resize" : "default";
        }
        canvas.addEventListener("pointermove", (event) => {
            const p = point(event),
                drag = c.drag;
            if (drag) {
                if (event.pointerId !== drag.pointerId) return;
                const dx = p.x - drag.start.x,
                    dy = p.y - drag.start.y;
                const moveX = Math.abs(dx) > 3,
                    moveY = drag.mode === "pan" && Math.abs(dy) > 3;
                if (!drag.moved && !moveX && !moveY) return;
                if (!drag.moved) remember(drag.view);
                drag.moved = true;
                if (moveX || drag.moveX) {
                    drag.moveX = true;
                    c.x = VP.panClamped(drag.x, (-dx / c.geometry.pw) * VP.span(drag.x), c.bounds, minimumXSpan());
                    custom();
                    follow(false);
                }
                if (moveY || drag.moveY) {
                    drag.moveY = true;
                    c.y = VP.pan(drag.y, (dy / c.geometry.ph) * VP.span(drag.y));
                    c.autoY = false;
                    c.fitRequested = false;
                    c.fitHold = null;
                }
                c.pointer = p;
                dirty();
                return;
            }
            const area = region(p.x, p.y);
            cursor(area);
            c.pointer = area === "plot" ? p : null;
            dirty();
        });
        canvas.addEventListener("pointerleave", () => {
            if (c.drag) return;
            c.pointer = null;
            cursor("none");
            dirty();
        });
        canvas.addEventListener("pointerdown", (event) => {
            const p = point(event);
            if (c.drag || ![0, 1].includes(event.button) || region(p.x, p.y) !== "plot" || !c.x || !c.y) return;
            event.preventDefault();
            canvas.focus({ preventScroll: true });
            settle();
            c.drag = {
                mode: event.button === 1 ? "x" : "pan",
                moved: false,
                pointerId: event.pointerId,
                start: p,
                x: copy(c.x),
                y: copy(c.y),
                view: snapshot()
            };
            c.pointer = p;
            stage.classList.add("dragging");
            canvas.setPointerCapture(event.pointerId);
        });
        function endDrag(event) {
            if (!c.drag || c.drag.pointerId !== event.pointerId) return;
            c.suppressClickUntil = c.drag.moved ? clock.now() + 50 : 0;
            c.drag = null;
            stage.classList.remove("dragging");
            if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
            const p = point(event);
            const area = event.type === "pointerup" ? region(p.x, p.y) : "none";
            cursor(area);
            c.pointer = area === "plot" ? p : null;
            dirty();
        }
        for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) canvas.addEventListener(type, endDrag);
        canvas.addEventListener("auxclick", (event) => {
            if (event.button === 1) event.preventDefault();
        });
        canvas.addEventListener(
            "wheel",
            (event) => {
                const p = point(event),
                    area = region(p.x, p.y);
                if (area === "none" || !c.x || !c.y || c.drag || !Number.isFinite(event.deltaY) || !event.deltaY)
                    return;
                event.preventDefault();
                settle();
                const now = clock.now();
                if (now - c.lastWheel > 250 || c.wheelArea !== area) remember();
                c.lastWheel = now;
                c.wheelArea = area;
                const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1;
                const factor = Math.exp(Math.max(-4, Math.min(4, event.deltaY * unit * 0.0015)));
                if (area === "plot" || area === "x") {
                    const anchor = c.x.min + ((p.x - c.geometry.padL) / c.geometry.pw) * VP.span(c.x);
                    c.x = VP.zoomClamped(c.x, factor, anchor, c.bounds, minimumXSpan());
                    custom();
                    follow(true);
                }
                if (area === "plot" || area === "y") {
                    const ratio = Math.max(0, Math.min(1, (p.y - c.geometry.padT) / c.geometry.ph));
                    const minY = Math.max(Number.EPSILON, Math.abs(c.y.min / 2 + c.y.max / 2) * 1e-12);
                    c.y = VP.zoom(c.y, factor, c.y.max - ratio * VP.span(c.y), minY);
                    c.autoY = false;
                    c.fitRequested = false;
                    c.fitHold = null;
                }
                c.pointer = area === "plot" ? p : null;
                dirty();
            },
            { passive: false }
        );
        canvas.tabIndex = 0;
        canvas.addEventListener("keydown", (event) => {
            if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "z") {
                event.preventDefault();
                event.stopPropagation();
                undo();
            }
        });
        function snapDraggedEdges(maxTolerance, commitFollow = true) {
            if (!c.x || !c.bounds) return;
            const width = VP.span(c.x),
                tolerance = Math.min(maxTolerance, width * 0.25);
            if (c.x.min - c.bounds.min <= tolerance) {
                c.x = VP.clamp({ min: c.bounds.min, max: c.bounds.min + width }, c.bounds, minimumXSpan());
                c.startPinned = true;
                c.follow = commitFollow && VP.isAtEnd(c.x, c.bounds, tolerance);
                return;
            }
            if (c.bounds.max - c.x.max <= tolerance) {
                c.x = VP.followEnd(c.x, c.bounds, c.bounds, minimumXSpan());
                c.startPinned = c.x.min === c.bounds.min;
                c.follow = commitFollow;
                return;
            }
            c.startPinned = false;
            c.follow = false;
        }
        function setHighlightRange(range) {
            const prev = c.analysisRange;
            const sameWindow =
                prev?.name === range?.name &&
                prev?.fftSize === range?.fftSize &&
                prev?.sampleCount === range?.sampleCount &&
                prev?.sourceMode === range?.sourceMode;
            if (
                sameWindow &&
                prev?.min === range?.min &&
                prev?.max === range?.max &&
                prev?.gapCount === range?.gapCount &&
                prev?.truncated === range?.truncated &&
                prev?.liveAnchored === range?.liveAnchored
            )
                return;
            // Filter small timing fluctuations once per new full window, independent of paint rate.
            // Keep the exact interval for inspection, partial captures and discontinuities.
            const span = range ? range.max - range.min : 0;
            const delta = span - c.highlightSpan;
            if (
                sameWindow &&
                range?.liveAnchored &&
                prev?.liveAnchored &&
                range.sampleCount === range.fftSize &&
                range.max > prev.max &&
                Math.abs(delta) <= span * 0.05
            ) {
                const pixel = c.x && c.geometry?.pw ? (c.x.max - c.x.min) / c.geometry.pw : 0;
                if (Math.abs(delta) > pixel) c.highlightSpan += delta * 0.2;
            } else c.highlightSpan = span;
            c.analysisRange = range ? { ...range } : null;
            // A running waveform will paint its next update on the normal cadence.
            // Never force a second fast draw solely to move the analysis band.
            state.dirty = true;
        }
        function displayHighlightRange(live) {
            const r = c.analysisRange;
            if (!r?.liveAnchored || !live || !c.x || !c.bounds || c.x.max > r.anchorUntil) return r;
            const span = c.highlightSpan;
            if (!Number.isFinite(span) || span < 0) return r;
            if (c.x.max === r.max && span === r.max - r.min) return r;
            return { ...r, min: Math.max(c.bounds.min, c.x.max - span), max: c.x.max };
        }
        function clear() {
            reset();
            Object.assign(c, {
                heldFitX: null,
                acquisitionStopped: false,
                rangeStats: null,
                bounds: null,
                x: null,
                y: null,
                autoY: true,
                fitMode: "fill",
                follow: true,
                startPinned: false,
                endpointDrag: null,
                timelineDrag: false,
                pointer: null,
                hoverAxis: null,
                drag: null,
                curveGeometry: null,
                prepared: null,
                hits: [],
                geometry: null,
                analysisRange: null,
                highlightSpan: 0
            });
        }
        return {
            snapshot,
            remember,
            undo,
            fit,
            holdAxes,
            acquisitionChanged,
            acquisitionStatus,
            commitFollow,
            syncBounds,
            reset,
            clear,
            dirty,
            snapDraggedEdges,
            setHighlightRange,
            displayHighlightRange,
            canvasSize,
            invalidateCanvas,
            themeStyle,
            invalidateTheme,
            allowClick: () => clock.now() >= c.suppressClickUntil
        };
    }
    return { create };
});
