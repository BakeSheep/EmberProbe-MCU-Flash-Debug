"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeSidebarEasterEgg = factory();
})(globalThis, function () {
    const TRIPLE_CLICK_COUNT = 3;
    const TRIPLE_CLICK_WINDOW_MS = 600;
    const SECOND_WAVE_DELAY_MS = 320;
    const GRAVITY_PX_S2 = 480;
    const PALETTE = ["#ff6b35", "#f7b801", "#ff4d8d", "#2ec4b6", "#3a86ff", "#9b5de5", "#fb5607"];

    // Per-version easter egg registry. Versions absent from this map keep the triple-click entry point inert.
    const VERSION_EASTER_EGGS = Object.freeze({
        "0.9.5": Object.freeze({
            id: "downloads-10k",
            badgeKey: "egg.v095.badge",
            metricKey: "egg.v095.metric",
            titleKey: "egg.v095.title",
            bodyKey: "egg.v095.body"
        })
    });

    /**
     * Normalize a version string or build label (for example `v0.9.5` or `v0.9.5 beta`) to its bare version core.
     */
    function normalizeVersion(raw) {
        return String(raw || "")
            .trim()
            .replace(/^v/i, "")
            .replace(/\s+beta$/i, "")
            .trim();
    }

    /**
     * Resolve the easter egg descriptor registered for `version`, or `null` when the version has none.
     */
    function resolveEasterEgg(version) {
        const key = normalizeVersion(version);
        if (!key || !Object.hasOwn(VERSION_EASTER_EGGS, key)) return null;
        return VERSION_EASTER_EGGS[key];
    }

    function pickColor(index) {
        return PALETTE[index % PALETTE.length];
    }

    function createParticle(side, width, height, yRatio, index) {
        const speedXBase = Math.max(220, width);
        const speedYBase = Math.max(420, height);
        const roll = Math.random();
        const kind = roll < 0.5 ? "ribbon" : roll < 0.85 ? "confetti" : "dot";
        const dir = side === "left" ? 1 : -1;
        return {
            kind,
            x: side === "left" ? -4 : width + 4,
            y: height * yRatio + (Math.random() - 0.5) * 44,
            vx: dir * speedXBase * (0.85 + Math.random() * 0.9),
            vy: -speedYBase * (0.55 + Math.random() * 0.6),
            length: kind === "ribbon" ? 15 + Math.random() * 11 : 7 + Math.random() * 5,
            width: kind === "ribbon" ? 4 + Math.random() * 2 : 4 + Math.random() * 3,
            radius: 2 + Math.random() * 1.5,
            rotation: Math.random() * Math.PI * 2,
            spin: (Math.random() - 0.5) * 9,
            flipPhase: Math.random() * Math.PI * 2,
            flipSpeed: 4 + Math.random() * 5,
            swayPhase: Math.random() * Math.PI * 2,
            swayFreq: 3 + Math.random() * 4,
            swayAmp: 22 + Math.random() * 28,
            waveAmp: 2.5 + Math.random() * 2.5,
            color: pickColor(index + Math.floor(Math.random() * PALETTE.length)),
            age: 0,
            life: 2.6 + Math.random() * 1.8
        };
    }

    function drawParticle(ctx, p) {
        const remaining = 1 - p.age / p.life;
        const alpha = remaining < 0.25 ? Math.max(0, remaining / 0.25) : 1;
        if (alpha <= 0) return;

        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rotation);
        const flip = Math.cos(p.flipPhase);

        if (p.kind === "dot") {
            ctx.fillStyle = p.color;
            ctx.beginPath();
            ctx.arc(0, 0, p.radius, 0, Math.PI * 2);
            ctx.fill();
        } else if (p.kind === "confetti") {
            ctx.scale(1, Math.max(0.22, Math.abs(flip)));
            ctx.fillStyle = p.color;
            ctx.fillRect(-p.length / 2, -p.width / 2, p.length, p.width);
        } else {
            ctx.strokeStyle = p.color;
            ctx.lineWidth = p.width * (0.45 + 0.55 * Math.abs(flip));
            ctx.lineCap = "round";
            ctx.lineJoin = "round";
            const half = p.length / 2;
            const wave = Math.sin(p.flipPhase) * p.waveAmp;
            ctx.beginPath();
            ctx.moveTo(-half, 0);
            ctx.quadraticCurveTo(-half * 0.35, wave, 0, 0);
            ctx.quadraticCurveTo(half * 0.35, -wave, half, 0);
            ctx.stroke();
        }
        ctx.restore();
    }

    function buildStage(document, egg, t, onReplay, onClose) {
        const stage = document.createElement("div");
        stage.id = "easterEggStage";
        stage.className = "easter-egg-stage";
        stage.setAttribute("role", "dialog");
        stage.setAttribute("aria-modal", "true");
        stage.setAttribute("aria-label", t("egg.stageLabel"));
        stage.dataset.eggId = egg.id;

        const canvas = document.createElement("canvas");
        canvas.id = "easterEggCanvas";
        canvas.className = "easter-egg-canvas";
        canvas.setAttribute("aria-hidden", "true");

        const card = document.createElement("div");
        card.className = "easter-egg-card";

        const mark = document.createElement("div");
        mark.className = "easter-egg-mark";
        mark.setAttribute("aria-hidden", "true");
        mark.textContent = "EP";

        const localized = (tag, className, key) => {
            const el = document.createElement(tag);
            el.className = className;
            el.setAttribute("data-i18n", key);
            el.textContent = t(key);
            return el;
        };

        const badge = localized("div", "easter-egg-badge", egg.badgeKey);
        const metric = localized("div", "easter-egg-metric", egg.metricKey);
        const title = localized("h2", "easter-egg-title", egg.titleKey);
        const body = localized("p", "easter-egg-body", egg.bodyKey);

        const actions = document.createElement("div");
        actions.className = "easter-egg-actions";

        const replayBtn = localized("button", "mini", "egg.replay");
        replayBtn.id = "easterEggReplay";
        replayBtn.type = "button";
        replayBtn.addEventListener("click", onReplay);

        const closeBtn = localized("button", "mini primary", "egg.back");
        closeBtn.id = "easterEggClose";
        closeBtn.type = "button";
        closeBtn.addEventListener("click", onClose);

        actions.append(replayBtn, closeBtn);
        card.append(mark, badge, metric, title, body, actions);
        stage.append(canvas, card);
        return { stage, canvas, closeBtn };
    }

    /**
     * Attach the permanent triple-click entry point to the sidebar version badge.
     */
    function create({ document, version, t }) {
        const view = document.defaultView || globalThis;
        const triggerEl = document.querySelector(".toolbar .build-version");

        let clickCount = 0;
        let lastClickAt = 0;
        let active = false;
        let stage = null;
        let canvas = null;
        let ctx = null;
        let rafId = 0;
        let waveTimer = null;
        let particles = [];
        let lastFrameAt = 0;
        let savedScrollTop = 0;
        let activeEgg = null;
        let viewportWidth = 0;
        let viewportHeight = 0;

        function viewportSize() {
            const box = view.EmberProbePageZoom?.viewport
                ? view.EmberProbePageZoom.viewport(view)
                : { width: view.innerWidth || 300, height: view.innerHeight || 600 };
            return {
                width: Math.max(200, Math.round(box.width || 300)),
                height: Math.max(240, Math.round(box.height || 600))
            };
        }

        function resizeCanvas() {
            if (!canvas) return;
            const size = viewportSize();
            viewportWidth = size.width;
            viewportHeight = size.height;
            const dpr = Math.min(2, view.devicePixelRatio || 1);
            canvas.width = Math.round(viewportWidth * dpr);
            canvas.height = Math.round(viewportHeight * dpr);
            ctx = canvas.getContext?.("2d") || null;
            ctx?.setTransform?.(dpr, 0, 0, dpr, 0, 0);
        }

        function spawnWave(countPerSide, yRatio) {
            for (let i = 0; i < countPerSide; i++) {
                particles.push(createParticle("left", viewportWidth, viewportHeight, yRatio, i));
                particles.push(createParticle("right", viewportWidth, viewportHeight, yRatio, i + 1));
            }
        }

        function stepParticles(dt) {
            const clamped = Math.max(0.001, Math.min(0.05, dt));
            const drag = Math.pow(0.985, clamped * 60);
            const next = [];
            for (const p of particles) {
                p.age += clamped;
                if (p.age >= p.life) continue;
                p.vx *= drag;
                p.vy = p.vy * drag + GRAVITY_PX_S2 * clamped;
                p.x += (p.vx + Math.sin(p.age * p.swayFreq + p.swayPhase) * p.swayAmp) * clamped;
                p.y += p.vy * clamped;
                p.rotation += p.spin * clamped;
                p.flipPhase += p.flipSpeed * clamped;
                if (p.y <= viewportHeight + 48) next.push(p);
            }
            particles = next;
        }

        function draw() {
            if (!ctx) return;
            ctx.clearRect(0, 0, viewportWidth, viewportHeight);
            for (const p of particles) drawParticle(ctx, p);
        }

        function frame(timestamp) {
            rafId = 0;
            if (!active) return;
            const now = typeof timestamp === "number" ? timestamp : view.Date.now();
            const dt = lastFrameAt ? (now - lastFrameAt) / 1000 : 0.016;
            lastFrameAt = now;
            stepParticles(dt);
            draw();
            if (particles.length > 0 || waveTimer !== null) {
                rafId = view.requestAnimationFrame(frame);
            }
        }

        function startLoop() {
            if (rafId || !active) return;
            lastFrameAt = 0;
            rafId = view.requestAnimationFrame(frame);
        }

        function cancelCelebration() {
            if (rafId) {
                view.cancelAnimationFrame(rafId);
                rafId = 0;
            }
            if (waveTimer !== null) {
                view.clearTimeout(waveTimer);
                waveTimer = null;
            }
        }

        function launchCelebration() {
            if (!active) return;
            cancelCelebration();
            particles = [];
            spawnWave(42, 0.62);
            spawnWave(16, 0.42);
            const reducedMotion = view.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
            if (reducedMotion) {
                for (let i = 0; i < 8; i++) stepParticles(0.04);
                draw();
                return;
            }
            draw();
            startLoop();
            waveTimer = view.setTimeout(() => {
                waveTimer = null;
                if (!active) return;
                spawnWave(26, 0.48);
                startLoop();
            }, SECOND_WAVE_DELAY_MS);
        }

        function onKeyDown(event) {
            if (active && event.key === "Escape") {
                event.preventDefault();
                close();
            }
        }

        function resize() {
            if (!active || !canvas) return;
            resizeCanvas();
            draw();
        }

        function onResize() {
            resize();
        }

        function close() {
            if (!active) return;
            active = false;
            cancelCelebration();
            particles = [];
            view.removeEventListener("keydown", onKeyDown);
            view.removeEventListener("resize", onResize);
            stage?.remove();
            stage = null;
            canvas = null;
            ctx = null;
            activeEgg = null;
            document.body.classList.remove("easter-egg-active");
            document.documentElement.scrollTop = savedScrollTop;
            document.body.scrollTop = savedScrollTop;
        }

        function open(egg) {
            if (active) close();
            savedScrollTop = document.documentElement.scrollTop || document.body.scrollTop || 0;
            active = true;
            activeEgg = egg;
            const built = buildStage(document, egg, t, launchCelebration, close);
            stage = built.stage;
            canvas = built.canvas;
            document.body.appendChild(stage);
            document.body.classList.add("easter-egg-active");
            document.documentElement.scrollTop = 0;
            document.body.scrollTop = 0;
            view.addEventListener("keydown", onKeyDown);
            view.addEventListener("resize", onResize);
            resizeCanvas();
            launchCelebration();
            built.closeBtn.focus?.();
        }

        function onTriggerClick(event) {
            if (active) return;
            if (typeof event?.button === "number" && event.button !== 0) return;
            const now = view.Date.now();
            clickCount = clickCount > 0 && now - lastClickAt <= TRIPLE_CLICK_WINDOW_MS ? clickCount + 1 : 1;
            lastClickAt = now;
            if (clickCount < TRIPLE_CLICK_COUNT) return;
            clickCount = 0;
            lastClickAt = 0;
            const egg = resolveEasterEgg(version);
            if (!egg) return;
            open(egg);
        }

        triggerEl?.addEventListener("click", onTriggerClick);

        return {
            isActive: () => active,
            close,
            render() {
                if (!active || !stage || !activeEgg) return;
                stage.setAttribute("aria-label", t("egg.stageLabel"));
            },
            resize,
            dispose() {
                close();
                triggerEl?.removeEventListener("click", onTriggerClick);
            }
        };
    }

    return {
        TRIPLE_CLICK_COUNT,
        TRIPLE_CLICK_WINDOW_MS,
        VERSION_EASTER_EGGS,
        normalizeVersion,
        resolveEasterEgg,
        create
    };
});
