"use strict";

// The guided tour around the mockup. The frames are same-origin, so the tour reads real element positions and
// listens to real input. A step only completes on what the visitor does, or on what the mockup then shows.
(() => {
    const params = new URLSearchParams(location.search);
    const englishPage = document.body.dataset.lang === "en";
    const prefix = englishPage ? "../../" : "../";
    const language = params.get("lang") === "en" || (!params.has("lang") && englishPage) ? "en" : "zh";
    const home = prefix + (language === "en" ? "en/" : "");
    const c = JSON.parse(document.getElementById("demo-translations").textContent)[language];
    const { chapters = [] } = window.EmberProbeTour || {};
    const element = (id) => document.getElementById(id);
    const source = (chapter) =>
        `${englishPage ? "../../demo/" : ""}editor/?lang=${language}&theme=light${chapter?.query ?? ""}`;
    const narrow = window.matchMedia?.("(max-width: 900px)");
    const POLL = 150;
    const SPOT_PADDING = 4;

    const state = {
        chapter: Math.max(
            0,
            chapters.findIndex((chapter) => chapter.id === params.get("chapter"))
        ),
        step: 0,
        done: new Set(),
        skipped: new Set(),
        partial: new Set(),
        error: false,
        active: false,
        preparing: false,
        settling: false
    };
    // Bumped whenever a chapter starts or the tour stops, so a slower setup never touches a newer frame.
    let run = 0;
    let spotted = null;
    let animation = 0;
    let pendingSince = 0;
    const listened = new WeakSet();

    document.documentElement.lang = c.htmlLang;
    document.title = c.demoTitle;
    document.body.dataset.lang = language;
    for (const [id, key] of Object.entries({
        "back-label": "back",
        "simulation-label": "simulation",
        "reset-demo": "reset",
        "tour-heading": "tourTitle",
        "tour-exit": "tourExit",
        "tour-resume": "tourResume",
        "tour-preparing": "tourPreparing",
        "mobile-hint": "mobileHint",
        "mobile-link": "mobileLink",
        "load-editor": "loadEditor",
        "demo-language": "language"
    }))
        element(id).textContent = c[key];
    element("demo-back").href = home;
    element("mobile-link").href = home + "#config";
    element("demo-editor").title = c.demoTitle;
    element("demo-editor").parentElement.setAttribute("aria-label", c.simulation);
    document.body.classList.remove("tour-static");
    element("load-editor").hidden = false;
    if (!chapters.length) {
        document.body.classList.add("tour-unavailable");
        element("mobile-hint").textContent = c.tourMissing;
        element("load-editor").textContent = c.retry;
        element("load-editor").addEventListener("click", () => location.reload());
        return;
    }

    const frame = () => element("demo-editor");
    const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

    // A late setup or action must never access the next chapter's documents.
    let env;
    function environment(token) {
        const editor = frame();
        return {
            async sleep(ms) {
                await sleep(ms);
                if (token !== run) throw new Error("Tour restarted");
            },
            get shell() {
                return editor.contentDocument;
            },
            get sidebar() {
                return this.shell?.getElementById("sidebarFrame")?.contentDocument;
            },
            get chart() {
                return this.shell?.getElementById("livewatchFrame")?.contentDocument;
            },
            async until(condition, timeout = 10000) {
                const limit = Date.now() + timeout;
                while (Date.now() < limit) {
                    if (condition(this)) return;
                    await this.sleep(POLL);
                }
                throw new Error("Tour condition timed out");
            }
        };
    }

    async function bounded(action) {
        let timeout;
        try {
            await Promise.race([
                action(),
                new Promise((_, reject) => {
                    timeout = setTimeout(() => reject(new Error("Tour action timed out")), 15000);
                })
            ]);
        } finally {
            clearTimeout(timeout);
        }
    }

    function cancel() {
        run++;
        if (animation) cancelAnimationFrame(animation);
        animation = 0;
        spotted = null;
        element("tour-spot").hidden = true;
    }

    function failed(token) {
        if (token !== run) return;
        cancel();
        Object.assign(state, { error: true, preparing: false, settling: false });
        draw(true);
    }

    const replaceFrame = (src) => {
        // Replacing the frame discards all hosts, samples, pending debug starts and edited values.
        // Do not clear localStorage: other mockup tabs may be using the stored theme or background.
        const current = frame();
        const fresh = current.cloneNode(false);
        fresh.src = src;
        current.replaceWith(fresh);
    };

    function targetOf(step) {
        const doc = env[step.frame ?? "sidebar"];
        if (!doc) return null;
        return (typeof step.target === "function" ? step.target(doc) : doc.querySelector(step.target)) ?? null;
    }

    function currentStep() {
        if (!state.active || state.error || state.preparing || state.settling) return null;
        return chapters[state.chapter].steps[state.step] ?? null;
    }

    async function completeStep(step, skip = false) {
        if (currentStep() !== step) return;
        const token = run;
        state.settling = true;
        spotted = null;
        element("tour-spot").hidden = true;
        try {
            const after = skip ? step.skip : step.after;
            if (after) await bounded(() => after.call(step, env));
            if (token !== run) return;
            const chapter = chapters[state.chapter];
            if (skip) state.skipped.add(state.step);
            state.step++;
            // Omit dependent actions with their prerequisite. Never mark a skipped step as successful.
            while (chapter.steps[state.step]?.requires?.some((index) => state.skipped.has(index))) {
                state.skipped.add(state.step++);
            }
            if (state.step >= chapter.steps.length) {
                state.done.add(state.chapter);
                if (state.skipped.size) state.partial.add(state.chapter);
                else state.partial.delete(state.chapter);
            }
            state.settling = false;
            pendingSince = Date.now();
            draw(skip || step.done === "read");
        } catch {
            failed(token);
        }
    }

    function handleInput(event) {
        const step = currentStep();
        if (!step || typeof step.done !== "string") return;
        const wanted = { click: ["click"], input: ["input", "change"], hover: ["mouseover"] };
        const sliderKey =
            step.target === "#frequencyPreset" &&
            event.type === "keydown" &&
            /^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/.test(event.key);
        if (!sliderKey && !wanted[step.done]?.includes(event.type)) return;
        const target = targetOf(step);
        if (!target || event.target.ownerDocument !== target.ownerDocument || !target.contains(event.target)) return;
        // After the page's own handlers: a click may replace the very element the step was highlighting.
        const token = run;
        setTimeout(() => {
            if (token === run && currentStep() === step) completeStep(step);
        });
    }

    // Observe the mock's existing requests and replies only in the current editor. An old chapter's
    // pending writes, flash and downloads must never count towards a new attempt.
    function observeHost(current, chapter) {
        const shell = current.shell.defaultView;
        for (const name of ["sidebar", "chart"]) {
            const child = current[name].defaultView;
            shell.addEventListener("message", ({ source, data }) => {
                if (env !== current || source !== child || !data?.__emberprobeMock || !data.message) return;
                chapter.request?.(current, name, data.message);
            });
            child.addEventListener("message", ({ source, data }) => {
                if (env !== current || source !== shell || !data) return;
                chapter.reply?.(current, name, data);
            });
        }
    }

    function listen() {
        for (const doc of [env.shell, env.sidebar, env.chart]) {
            if (!doc || listened.has(doc)) continue;
            listened.add(doc);
            for (const type of ["click", "input", "change", "keydown", "mouseover"])
                doc.addEventListener(type, handleInput, true);
        }
    }

    // The target's box in the coordinates of the editor stage, clipped to the frames around it.
    function boxOf(target, step) {
        const box = target.getBoundingClientRect();
        let left = box.left;
        let top = box.top;
        let right = box.right;
        let bottom = box.bottom;
        const clip = (rect) => {
            left = Math.max(left + rect.left, rect.left);
            top = Math.max(top + rect.top, rect.top);
            right = Math.min(right + rect.left, rect.right);
            bottom = Math.min(bottom + rect.top, rect.bottom);
        };
        if (step.frame !== "shell") {
            const id = step.frame === "chart" ? "livewatchFrame" : "sidebarFrame";
            clip(env.shell.getElementById(id).getBoundingClientRect());
        }
        const stage = element("editor-stage").getBoundingClientRect();
        const outer = frame().getBoundingClientRect();
        clip({ left: outer.left - stage.left, top: outer.top - stage.top, right: stage.width, bottom: stage.height });
        return right - left > 1 && bottom - top > 1 ? { left, top, right, bottom } : null;
    }

    function canHit(target, box, step) {
        const outer = element("editor-stage").getBoundingClientRect();
        let x = outer.left + (box.left + box.right) / 2;
        let y = outer.top + (box.top + box.bottom) / 2;
        for (const parent of [
            frame(),
            step.frame === "shell"
                ? null
                : env.shell.getElementById(step.frame === "chart" ? "livewatchFrame" : "sidebarFrame")
        ]) {
            if (!parent) break;
            if (parent.ownerDocument.elementFromPoint(x, y) !== parent) return false;
            const rect = parent.getBoundingClientRect();
            x -= rect.left;
            y -= rect.top;
        }
        return target.contains(target.ownerDocument.elementFromPoint(x, y));
    }

    function placeSpot() {
        const spot = element("tour-spot");
        const step = currentStep();
        const target = step && spotted === step && targetOf(step);
        // A disabled control ignores input, so it is not offered until it can be used.
        const box = target?.isConnected && !target.disabled ? boxOf(target, step) : null;
        spot.hidden = !box || !canHit(target, box, step);
        if (!spot.hidden) {
            const width = box.right - box.left + SPOT_PADDING * 2;
            const height = box.bottom - box.top + SPOT_PADDING * 2;
            spot.style.width = `${width}px`;
            spot.style.height = `${height}px`;
            spot.style.transform = `translate(${box.left - SPOT_PADDING}px, ${box.top - SPOT_PADDING}px)`;
        }
        if (state.active && !state.error) animation = requestAnimationFrame(placeSpot);
    }

    function locate(target, step) {
        target.scrollIntoView({ block: "center", inline: "nearest" });
        // A fixed overlay (notably the file name prompt) doesn't scroll its outer iframe into view.
        const scroll = frame().parentElement;
        const view = scroll.getBoundingClientRect();
        const outer = frame().getBoundingClientRect();
        const box = target.getBoundingClientRect();
        let x = outer.left + box.left + box.width / 2;
        let y = outer.top + box.top + box.height / 2;
        if (step.frame !== "shell") {
            const inner = target.ownerDocument.defaultView.frameElement.getBoundingClientRect();
            x += inner.left;
            y += inner.top;
        }
        if (x - box.width / 2 < view.left || x + box.width / 2 > view.right)
            scroll.scrollLeft += x - view.left - view.width / 2;
        if (y - box.height / 2 < view.top || y + box.height / 2 > view.bottom)
            scroll.scrollTop += y - view.top - view.height / 2;
    }

    function poll() {
        const step = currentStep();
        if (!step) return;
        listen();
        const target = targetOf(step);
        // Loading has its own deadline in startChapter. Scrolling away or changing a prerequisite
        // after setup is a local interaction, not a failed simulator.
        const available = target?.getClientRects().length && !target.disabled;
        if (available) pendingSince = Date.now();
        element("tour-blocked").hidden = Date.now() - pendingSince < 2000;
        element("tour-locate").disabled = !available;
        if (available && spotted !== step) {
            spotted = step;
            locate(target, step);
        }
        const retry = step.retry?.(env);
        if (retry !== undefined) {
            state.step = retry;
            spotted = null;
            pendingSince = Date.now();
            element("tour-spot").hidden = true;
            draw(true);
        } else if (typeof step.done === "function" && step.done(env)) completeStep(step);
    }

    function stepRow(step, index) {
        const [title, detail] = step[language];
        const status = state.skipped.has(index)
            ? "skipped"
            : index < state.step
              ? "done"
              : index === state.step
                ? "current"
                : "";
        const row = document.createElement("li");
        row.className = `tour-step ${status}`;
        if (state.skipped.has(index)) row.append(c.skipped + " · ");
        row.append(Object.assign(document.createElement("strong"), { textContent: title }));
        if (index === state.step) row.append(Object.assign(document.createElement("span"), { textContent: detail }));
        return row;
    }

    function actionRow() {
        const chapter = chapters[state.chapter];
        const row = document.createElement("div");
        row.className = "tour-actions";
        const button = (text, primary, action) => {
            const control = Object.assign(document.createElement("button"), { type: "button", textContent: text });
            control.className = primary ? "tour-button primary" : "tour-button";
            control.addEventListener("click", action);
            row.append(control);
            return control;
        };
        if (state.error) {
            row.append(Object.assign(document.createElement("p"), { textContent: c.tourError }));
            button(c.retry, true, () => startChapter(state.chapter));
            button(c.back, false, () => location.assign(home));
            return row;
        }
        if (state.step >= chapter.steps.length) {
            const next = chapters
                .map((_, offset) => (state.chapter + 1 + offset) % chapters.length)
                .find((index) => !state.done.has(index));
            const message = state.skipped.size
                ? c.tourPartial
                : next === undefined && !state.partial.size
                  ? c.tourAllDone
                  : c.tourChapterDone;
            row.append(Object.assign(document.createElement("p"), { textContent: message }));
            if (next === undefined) button(c.tourExit, true, stopTour);
            else button(c.tourNextChapter, true, () => startChapter(next));
            return row;
        }
        const step = chapter.steps[state.step];
        if (step.done === "read") button(c.tourNext, true, () => completeStep(step));
        else button(c.tourSkip, false, () => completeStep(step, true));
        const find = button(c.tourLocate, false, () => {
            const target = targetOf(step);
            if (!target || target.disabled) return;
            locate(target, step);
            target.focus({ preventScroll: true });
        });
        find.id = "tour-locate";
        find.disabled = true;
        const hint = document.createElement("p");
        hint.id = "tour-blocked";
        hint.setAttribute("role", "status");
        hint.hidden = true;
        hint.textContent = c.tourBlocked;
        row.append(hint);
        return row;
    }

    function draw(focus = false) {
        const chapter = chapters[state.chapter];
        element("demo-language").href = prefix + (language === "en" ? "demo/" : "en/demo/") + "?chapter=" + chapter.id;
        const list = element("tour-chapters");
        list.replaceChildren();
        chapters.forEach((chapter, index) => {
            const item = document.createElement("li");
            const current = index === state.chapter;
            item.className = `tour-chapter${current ? " current" : ""}${state.done.has(index) ? " done" : ""}`;
            const open = document.createElement("button");
            open.type = "button";
            open.append(
                Object.assign(document.createElement("span"), {
                    className: "number",
                    textContent: state.partial.has(index) ? "–" : state.done.has(index) ? "✓" : String(index + 1)
                }),
                Object.assign(document.createElement("span"), { textContent: chapter.title[language] })
            );
            if (current) open.setAttribute("aria-current", "step");
            open.addEventListener("click", () => startChapter(index));
            item.append(open);
            if (current) {
                const steps = document.createElement("ol");
                steps.className = "tour-steps";
                steps.append(...chapter.steps.map(stepRow));
                item.append(steps);
                if (!state.preparing) item.append(actionRow());
            }
            list.append(item);
        });
        document.body.classList.toggle("tour-on", state.active);
        document.body.classList.toggle("tour-preparing", state.active && state.preparing);
        const current = list.querySelector(".current .tour-step.current");
        const actions = list.querySelector(".tour-actions");
        const message = state.error
            ? c.tourError
            : state.preparing
              ? c.tourPreparing
              : current?.textContent || actions?.querySelector("p")?.textContent || "";
        element("tour-status").textContent = chapter.title[language] + " · " + message;
        const target = state.error ? actions : current || actions;
        if (state.active) {
            target?.scrollIntoView?.({ block: "nearest" });
            if (focus) {
                target.tabIndex = -1;
                target.focus({ preventScroll: true });
            }
        }
    }

    async function startChapter(index) {
        if (!chapters[index] || narrow?.matches) return;
        cancel();
        const token = run;
        const chapter = chapters[index];
        Object.assign(state, { chapter: index, step: 0, active: true, error: false, preparing: true, settling: false });
        state.skipped.clear();
        state.done.delete(index);
        state.partial.delete(index);
        draw();
        replaceFrame(source(chapter));
        env = environment(token);
        try {
            await bounded(async () => {
                const current = env;
                await current.until(
                    () => current.sidebar?.getElementById("liveToggle") && current.chart?.getElementById("run")
                );
                await current.until(
                    () =>
                        current.shell.readyState === "complete" &&
                        current.chart.getElementById("vars")?.textContent.includes("g_motor_rpm") &&
                        current.sidebar.querySelector(".av-watch")
                );
                await chapter.setup?.(current);
                await current.sleep(POLL);
            });
            if (token !== run) return;
            if (chapter.request || chapter.reply) observeHost(env, chapter);
            state.preparing = false;
            pendingSince = Date.now();
            draw(true);
            poll();
            animation = requestAnimationFrame(placeSpot);
        } catch {
            failed(token);
        }
    }

    function stopTour() {
        cancel();
        Object.assign(state, { active: false, preparing: false, settling: false });
        draw();
        element("tour-resume").focus();
    }

    element("tour-exit").addEventListener("click", stopTour);
    element("tour-resume").addEventListener("click", () => startChapter(state.chapter));
    element("reset-demo").addEventListener("click", () => {
        state.done.clear();
        state.partial.clear();
        if (narrow?.matches) replaceFrame(source());
        else startChapter(0);
    });
    element("load-editor").addEventListener("click", () => {
        replaceFrame(source());
        element("load-editor").hidden = true;
        frame().parentElement.focus();
    });
    setInterval(poll, POLL);
    document.addEventListener("visibilitychange", () => {
        pendingSince = Date.now();
    });
    if (!narrow?.matches) startChapter(state.chapter);
    else draw();
    narrow?.addEventListener("change", (event) => {
        if (!event.matches) return startChapter(state.chapter);
        stopTour();
        frame().removeAttribute("src");
        document.body.classList.remove("tour-static");
        element("load-editor").hidden = false;
    });
})();
