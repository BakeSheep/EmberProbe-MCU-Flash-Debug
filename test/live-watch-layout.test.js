"use strict";
const assert = require("assert");
const { render } = require("./helpers/render-webview");
const { scenario } = require("./helpers/scenario");
const { getLiveWatchContent } = require("../src/liveWatchView");
const runtime = require("../src/webview/runtime");

scenario("Waveform toolbar wraps in complete rows and import headings keep their column alignment", () => {
    const view = render(getLiveWatchContent({}, "en"), {}, { keepStyles: true });
    try {
        const { document, window } = view;
        const style = (selector) => window.getComputedStyle(document.querySelector(selector));
        assert.strictEqual(style(".sampling-tools").display, "contents");
        assert(document.querySelector(".history-tools > #chartSettings"));
        assert.strictEqual(style(".history-tools").flexShrink, "0");
        for (const selector of ["#run", "#fftToggle", "#freeze", "#clear", "#import"]) {
            assert.strictEqual(style(selector).height, style("#addName").height, selector);
            assert.strictEqual(style(selector).alignItems, "center", selector);
            assert.strictEqual(style(selector).justifyContent, "center", selector);
        }
        assert.strictEqual(style("#fftExport").height, style("#fftSettingsToggle").height);
        assert.strictEqual(style("#impFilter").height, style("#impUserOnly").height);
        assert.strictEqual(style(".imp-head").flexShrink, "0");
        assert.strictEqual(style(".imp-head").scrollbarGutter, style(".imp-list").scrollbarGutter);
    } finally {
        view.close();
    }
});

scenario("Variable suggestions stay on screen after the input wraps to the left edge", () => {
    const view = render(getLiveWatchContent({}, "en"));
    try {
        const { document, window } = view;
        const input = document.getElementById("addName");
        const drop = document.getElementById("acDrop");
        const symbols = [{ name: "counter", typeName: "volatile uint32_t *", address: 0x20000000, size: 4 }];
        view.send({ type: "variablesListReset", version: "elf" });
        view.send({ type: "variablesListChunk", version: "elf", symbols });
        let left = -128;
        drop.getBoundingClientRect = () => ({ left, right: left + 280 });
        input.value = "count";
        input.dispatchEvent(new window.Event("input"));
        assert.strictEqual(drop.querySelector(".ac-type").title, symbols[0].typeName);
        assert.strictEqual(drop.style.transform, "translateX(142px)");
        left = 200;
        window.dispatchEvent(new window.Event("resize"));
        assert.strictEqual(drop.style.transform, "");
        view.assertHealthy();
    } finally {
        view.close();
    }
});

scenario("The waveform workspace fills the space below the toolbar", () => {
    const view = render(getLiveWatchContent({}, "en"), {}, { keepStyles: true });
    try {
        const { document, window } = view;
        const header = document.querySelector(".top");
        assert(!document.getElementById("count"), "sidebar header count badge is removed");
        const fftToggle = document.querySelector(".toolbar .sampling-tools #fftToggle");
        assert(fftToggle, "FFT button lives in the top sampling toolbar");
        assert.strictEqual(fftToggle.previousElementSibling, document.getElementById("run"));
        assert.strictEqual(fftToggle.querySelector("svg"), null, "FFT toolbar button has no icon");
        assert(!document.querySelector(".chart-head #fftToggle"));
        assert(document.querySelector(".chart-head .chart-head-actions #norm"));
        assert(document.querySelector(".chart-head .chart-head-actions #export"));
        assert(!document.querySelector(".toolbar #norm"));
        assert(!document.querySelector(".toolbar #export"));
        assert.strictEqual(
            document.getElementById("chartViewStatus").nextElementSibling,
            document.querySelector(".chart-head-actions")
        );
        assert.strictEqual(
            window.getComputedStyle(document.getElementById("chartViewStatus")).fontFamily,
            window.getComputedStyle(document.getElementById("points")).fontFamily
        );
        assert.strictEqual(
            window.getComputedStyle(document.getElementById("chartViewStatus")).lineHeight,
            window.getComputedStyle(document.getElementById("points")).lineHeight
        );
        const fftSettingsBtn = document.getElementById("fftSettingsToggle");
        const fftActionGroup = document.querySelector(".fft-actions");
        assert(fftSettingsBtn.classList.contains("fft-settings-btn"));
        assert(fftActionGroup);
        assert.deepStrictEqual(
            Array.from(fftActionGroup.querySelectorAll("button"), (btn) => btn.id),
            ["fftExport", "fftMaximize", "fftSettingsToggle"]
        );
        assert.strictEqual(window.getComputedStyle(fftSettingsBtn).borderRadius, "4px");
        const fullScreen = document.getElementById("fftMaximize");
        assert.equal(fullScreen.textContent, "Full screen");
        assert.equal(fullScreen.querySelector("svg"), null);
        assert.equal(document.getElementById("fftExport").disabled, true);
        assert.strictEqual(window.getComputedStyle(fftSettingsBtn).height, "24px");
        assert(document.querySelector("#chartTimePane > .chart-head + #chartStage + #chartOverview"));
        assert(document.querySelector("#chartTimePane + #fftSplitter[hidden] + #fftPane[hidden]"));
        assert(!document.getElementById("fftPeakHoldBtn"), "peak hold quick button is removed");
        assert(!document.getElementById("fftLegend"), "floating FFT legend list is removed");
        const focusBtn = document.getElementById("fftFocusBtn");
        assert(focusBtn, "compact FFT focus selector exists in header");
        assert.strictEqual(focusBtn.previousElementSibling, document.querySelector(".fft-quick"));
        assert.strictEqual(focusBtn.nextElementSibling, document.getElementById("fftActiveChips"));
        assert(document.getElementById("fftFocusPopup")?.hidden);
        assert(document.getElementById("fftSettingsPopup")?.hidden);
        assert(fftToggle.classList.contains("ghost"));
        document.getElementById("fftToggle").click();
        assert(!fftToggle.classList.contains("ghost"));
        fullScreen.click();
        assert.equal(fullScreen.textContent, "Restore split view");
        fullScreen.click();
        assert.equal(fullScreen.textContent, "Full screen");
        assert.strictEqual(window.getComputedStyle(document.getElementById("chartWrap")).borderTopWidth, "0px");
        assert.strictEqual(window.getComputedStyle(document.body).padding, "0px", "reset VS Code's webview insets");
        assert.strictEqual(window.getComputedStyle(document.querySelector(".chart-pane")).padding, "4px");
        assert.strictEqual(window.getComputedStyle(document.getElementById("chartTimePane")).borderRadius, "8px");
        assert.strictEqual(window.getComputedStyle(document.getElementById("fftPane")).borderRadius, "8px");
        assert.strictEqual(
            window.getComputedStyle(document.getElementById("fftSplitter")).backgroundColor,
            "rgba(0, 0, 0, 0)"
        );
        const sizes = document.getElementById("fftSize");
        assert.equal(sizes.value, "auto");
        assert.deepStrictEqual(
            Array.from(sizes.options, (option) => option.value),
            ["auto", "256", "512", "1024", "2048", "4096", "8192", "16384", "32768", "65536"]
        );
        assert.strictEqual(header.parentElement, document.body);
        assert.strictEqual(header.nextElementSibling, document.getElementById("layout"));
    } finally {
        view.close();
    }
});

scenario("FFT controls wrap as groups and marker readings stay outside the canvas", () => {
    const view = render(getLiveWatchContent({}, "zh"), {}, { keepStyles: true });
    try {
        const { document, window } = view;
        const style = (selector) => window.getComputedStyle(document.querySelector(selector));
        const chips = document.getElementById("fftActiveChips");
        chips.hidden = false;
        assert.equal(style(".fft-head").flexWrap, "wrap");
        assert.equal(style(".fft-actions").flexShrink, "0");
        assert.equal(style("#fftActiveChips").flexWrap, "wrap");
        assert(document.querySelector("#fftStage + .fft-telemetry > #fftMarkerHud + #fftSummary"));
        const stat = document.createElement("span");
        stat.className = "fft-stat";
        stat.appendChild(document.createElement("b"));
        document.getElementById("fftSummary").appendChild(stat);
        const reading = document.createElement("span");
        reading.className = "fft-marker-value";
        document.getElementById("fftMarkerHud").appendChild(reading);
        assert.equal(style(".fft-stat b").minWidth, "12ch");
        assert.equal(style(".fft-marker-value").minWidth, "17ch");
        const height = style(".fft-telemetry").flexBasis;
        assert.notEqual(height, "auto");
        document.getElementById("fftMarkerHud").hidden = false;
        assert.equal(style(".fft-telemetry").flexBasis, height);
        assert.equal(style("#fftSummary").display, "none");
        assert.notEqual(style("#fftMarkerHud").position, "absolute");
    } finally {
        view.close();
    }
});

scenario(
    "Collapsing the docked sidebar places chart-pane in the 1fr track instead of a hidden 0px splitter track",
    () => {
        const view = render(getLiveWatchContent({}, "en"), {}, { keepStyles: true });
        try {
            const { document, window } = view;
            const layout = document.getElementById("layout");
            const splitter = document.getElementById("sideSplitter");
            document.getElementById("sideToggle").click();
            assert(layout.classList.contains("side-collapsed"));
            const layoutStyle = window.getComputedStyle(layout);
            const splitterStyle = window.getComputedStyle(splitter);
            assert.strictEqual(splitterStyle.display, "none");
            assert.strictEqual(layoutStyle.gridTemplateColumns, "0 minmax(0, 1fr)");
        } finally {
            view.close();
        }
    }
);

const view = render(
    getLiveWatchContent({}, "en"),
    { sideHeight: 220 },
    {
        beforeParse(window) {
            window.innerWidth = 600;
        }
    }
);
try {
    const { document, window } = view;
    const layout = document.getElementById("layout");
    const pane = document.getElementById("valuePane");
    const splitter = document.getElementById("sideSplitter");
    layout.getBoundingClientRect = () => ({ width: window.innerWidth, height: 600 });
    pane.getBoundingClientRect = () => ({
        width: parseFloat(layout.style.getPropertyValue("--side-width")),
        height: parseFloat(layout.style.getPropertyValue("--side-height"))
    });
    const captures = new Set();
    splitter.setPointerCapture = (id) => captures.add(id);
    splitter.hasPointerCapture = (id) => captures.has(id);
    splitter.releasePointerCapture = (id) => captures.delete(id);
    const pointer = (type, x, y, id = 1, button = 0) => {
        const event = new window.MouseEvent(type, { clientX: x, clientY: y, button, cancelable: true });
        Object.defineProperty(event, "pointerId", { value: id });
        splitter.dispatchEvent(event);
    };
    const key = (value) => splitter.dispatchEvent(new window.KeyboardEvent("keydown", { key: value }));
    window.eval("panelLayout").apply();
    assert.strictEqual(document.getElementById("addBtn"), null);
    assert.strictEqual(layout.style.getPropertyValue("--side-height"), "220px");
    assert.strictEqual(splitter.getAttribute("aria-orientation"), "horizontal");
    pointer("pointerdown", 0, 220, 1, 2);
    assert.strictEqual(captures.size, 0, "ignore secondary mouse buttons");
    pointer("pointerdown", 0, 220);
    pointer("pointermove", 0, 300, 2);
    assert.strictEqual(layout.style.getPropertyValue("--side-height"), "220px", "ignore other pointers");
    pointer("pointermove", 0, 300);
    assert.strictEqual(layout.style.getPropertyValue("--side-height"), "300px");
    pointer("pointermove", 0, 900);
    assert.strictEqual(layout.style.getPropertyValue("--side-height"), "431px", "reserve space for the chart");
    pointer("pointerup", 0, 900);
    assert.strictEqual(view.getState().sideHeight, 431);
    assert.strictEqual(captures.size, 0);
    assert(!splitter.classList.contains("dragging"));
    key("ArrowUp");
    assert.strictEqual(view.getState().sideHeight, 421);
    key("ArrowLeft");
    assert.strictEqual(view.getState().sideHeight, 421, "use keys for the active orientation");
    pointer("pointerdown", 0, 421);
    pointer("pointermove", 0, -900);
    pointer("pointercancel", 0, -900);
    assert.strictEqual(view.getState().sideHeight, 100);
    pointer("pointermove", 0, 400);
    assert.strictEqual(view.getState().sideHeight, 100, "cancel removes drag listeners");
    document.getElementById("sideToggle").click();
    assert(layout.classList.contains("side-collapsed"));
    assert.strictEqual(splitter.tabIndex, -1);
    document.getElementById("sideToggle").click();
    assert.strictEqual(splitter.tabIndex, 0);
    window.innerWidth = 1200;
    window.eval("panelLayout").apply();
    assert.strictEqual(splitter.getAttribute("aria-orientation"), "vertical");
    pointer("pointerdown", 260, 0);
    pointer("pointermove", 350, 0);
    pointer("lostpointercapture", 350, 0);
    assert.strictEqual(view.getState().sideWidth, 350);
    key("ArrowRight");
    assert.strictEqual(view.getState().sideWidth, 360);
    assert.strictEqual(view.getState().sideHeight, 100, "wide and stacked dimensions are independent");

    // Title bar actions: switch the style and close the panel.
    const head = document.getElementById("panelHandle");
    const mode = document.getElementById("panelMode");
    const close = document.getElementById("panelClose");
    assert.strictEqual(mode.closest(".side-head"), head);
    assert.strictEqual(close.closest(".side-head"), head);
    assert.strictEqual(mode.getAttribute("aria-pressed"), "false");
    assert.strictEqual(mode.title, "Float as a card over the chart");
    assert.strictEqual(head.tabIndex, -1, "the docked title bar is not a drag handle");
    assert.strictEqual(pane.style.cssText, "", "the docked sidebar is sized by the grid");
    close.click();
    assert(layout.classList.contains("side-collapsed"));
    assert.strictEqual(view.getState().sideCollapsed, true);
    assert.strictEqual(
        document.activeElement,
        document.getElementById("sideToggle"),
        "focus moves to the reopen button"
    );
    document.getElementById("sideToggle").click();
    assert(!layout.classList.contains("side-collapsed"));

    const card = document.getElementById("importDiagnostics");
    runtime.renderElfDiagnostics(card, ["<script>bad()</script>", "warning", "warning", null], "", "ELF diagnostics");
    const toggle = () => card.querySelector(".notice-toggle");
    assert(!card.hidden);
    assert.strictEqual(toggle().getAttribute("aria-expanded"), "false");
    assert.strictEqual(card.querySelector(".notice-title").textContent, "ELF diagnostics");
    assert.strictEqual(card.querySelector(".notice-text").textContent, "<script>bad()</script>");
    assert.strictEqual(card.querySelector(".notice-diagnostic pre").textContent, "warning");
    assert.strictEqual(card.querySelector("script"), null);
    toggle().click();
    runtime.renderElfDiagnostics(card, ["second"], "failure", "ELF 解析诊断");
    assert.strictEqual(toggle().getAttribute("aria-expanded"), "true", "keep manual expansion on updates");
    assert(card.querySelector(".notice").classList.contains("notice--error"));
    assert.strictEqual(card.querySelector(".notice-text").textContent, "failure");
    runtime.renderElfDiagnostics(card, [], "", "ELF diagnostics");
    assert(card.hidden);
    runtime.renderElfDiagnostics(card, ["new ELF", "more"], "", "ELF diagnostics");
    assert.strictEqual(toggle().getAttribute("aria-expanded"), "false", "new diagnostic notices start collapsed");
    view.assertHealthy();
} finally {
    view.close();
}
console.log("Live-watch docked sidebar, title bar actions and collapsible diagnostics tests passed");

const floatingView = render(
    getLiveWatchContent({}, "en"),
    { panelMode: "floating", valuePanel: { x: 12, y: 40, w: 280, h: null } },
    {
        keepStyles: true,
        beforeParse(window) {
            window.innerWidth = 900;
        }
    }
);
try {
    const view = floatingView;
    const { document, window } = view;
    const layout = document.getElementById("layout");
    const pane = document.getElementById("valuePane");
    const head = document.getElementById("panelHandle");
    const handle = (edge) => pane.querySelector(`.float-resize[data-edge="${edge}"]`);
    let bounds = { width: 900, height: 600 };
    layout.getBoundingClientRect = () => bounds;
    const captures = new Set();
    for (const target of [head, ...pane.querySelectorAll(".float-resize")]) {
        target.setPointerCapture = (id) => captures.add(id);
        target.hasPointerCapture = (id) => captures.has(id);
        target.releasePointerCapture = (id) => captures.delete(id);
    }
    const pointer = (target, type, x, y, id = 1, button = 0, pointerType = undefined) => {
        const event = new window.MouseEvent(type, { clientX: x, clientY: y, button, cancelable: true });
        Object.defineProperty(event, "pointerId", { value: id });
        Object.defineProperty(event, "pointerType", { value: pointerType });
        target.dispatchEvent(event);
    };
    const key = (target, value, shiftKey = false) =>
        target.dispatchEvent(new window.KeyboardEvent("keydown", { key: value, shiftKey, cancelable: true }));
    const rect = () => ["left", "top", "width", "height"].map((name) => parseFloat(pane.style[name]));
    const resizeLayout = (width, height) => {
        bounds = { width, height };
        window.dispatchEvent(new window.Event("resize"));
    };
    window.eval("panelLayout").apply();
    const mode = document.getElementById("panelMode");
    assert(layout.classList.contains("panel-floating"));
    assert.strictEqual(document.getElementById("sideSplitter").tabIndex, -1, "the splitter is idle while floating");
    assert.strictEqual(mode.getAttribute("aria-pressed"), "true");
    assert.strictEqual(mode.title, "Dock as a sidebar");
    assert.strictEqual(head.tabIndex, 0);
    assert.strictEqual(pane.querySelectorAll(".float-resize").length, 8, "every edge and corner resizes");
    assert.deepStrictEqual(rect(), [12, 40, 280, 360], "restore the saved floating geometry");
    // Title bar buttons keep their own pointer and key events.
    const bubbling = (target, type, init) => {
        const event = new window.MouseEvent(type, {
            clientX: 0,
            clientY: 0,
            button: 0,
            bubbles: true,
            cancelable: true,
            ...init
        });
        Object.defineProperty(event, "pointerId", { value: 9 });
        target.dispatchEvent(event);
    };
    bubbling(mode, "pointerdown");
    assert(!pane.classList.contains("dragging"), "pressing a title bar button does not drag the card");
    mode.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    assert.deepStrictEqual(rect(), [12, 40, 280, 360], "arrow keys on a button do not move the card");

    pointer(head, "pointerdown", 100, 50, 1, 2);
    assert.strictEqual(captures.size, 0, "ignore secondary mouse buttons");
    pointer(head, "pointerdown", 100, 50);
    assert(pane.classList.contains("dragging"));
    pointer(head, "pointermove", 300, 300, 2);
    assert.deepStrictEqual(rect(), [12, 40, 280, 360], "ignore other pointers");
    pointer(head, "pointermove", 150, 80);
    assert.deepStrictEqual(rect(), [62, 70, 280, 360]);
    pointer(head, "pointermove", 3000, 3000);
    assert.deepStrictEqual(rect(), [612, 232, 280, 360], "the card stays inside the chart area");
    pointer(head, "pointerup", 3000, 3000);
    assert.strictEqual(captures.size, 0);
    assert(!pane.classList.contains("dragging"));
    assert.deepStrictEqual(view.getState().valuePanel, {
        x: 612,
        y: 232,
        w: 280,
        h: 360,
        dockRight: true,
        dockBottom: true
    });
    resizeLayout(700, 500);
    assert.deepStrictEqual(rect(), [412, 132, 280, 360], "a card docked to the edges follows them");
    key(head, "ArrowLeft");
    assert.deepStrictEqual(rect(), [402, 132, 280, 360]);
    assert.strictEqual(view.getState().valuePanel.dockRight, false, "moving away from the edge undocks it");
    key(head, "ArrowUp", true);
    assert.strictEqual(view.getState().valuePanel.y, 82);

    pointer(handle("w"), "pointerdown", 0, 0);
    pointer(handle("w"), "pointermove", -100, 0);
    assert.deepStrictEqual(rect(), [302, 82, 380, 360], "the west edge keeps the east edge in place");
    pointer(handle("w"), "pointermove", 500, 0);
    assert.deepStrictEqual(rect(), [462, 82, 220, 360], "respect the minimum width");
    pointer(handle("w"), "pointercancel", 500, 0);
    pointer(handle("w"), "pointermove", -100, 0);
    assert.deepStrictEqual(rect(), [462, 82, 220, 360], "cancel removes drag listeners");
    assert.strictEqual(view.getState().valuePanel.w, 220);

    pointer(handle("n"), "pointerdown", 0, 0);
    pointer(handle("n"), "pointermove", 0, -500);
    pointer(handle("n"), "lostpointercapture", 0, -500);
    assert.deepStrictEqual(rect(), [462, 8, 220, 434], "the north edge stops at the top margin");
    pointer(handle("se"), "pointerdown", 0, 0);
    pointer(handle("se"), "pointermove", 900, 900);
    pointer(handle("se"), "pointerup", 900, 900);
    assert.deepStrictEqual(rect(), [462, 8, 230, 484], "the corner resizes both axes up to the margins");
    key(handle("se"), "ArrowLeft", true);
    key(handle("se"), "ArrowUp");
    assert.deepStrictEqual(rect(), [462, 8, 220, 474], "keys resize from the focusable corner");
    // WSLg presses as a mouse but moves as a pen with another id.
    pointer(handle("se"), "pointerdown", 0, 0, 1, 0, "mouse");
    pointer(handle("se"), "pointermove", 5, 5, 17, 0, "pen");
    pointer(handle("se"), "pointerup", 5, 5, 1, 0, "mouse");
    assert.deepStrictEqual(rect(), [462, 8, 225, 479], "pen moves follow a mouse drag");
    pointer(handle("se"), "pointerdown", 0, 0, 1, 0, "touch");
    pointer(handle("se"), "pointermove", -5, -5, 2, 0, "touch");
    pointer(handle("se"), "pointerup", -5, -5, 1, 0, "touch");
    assert.deepStrictEqual(rect(), [462, 8, 225, 479], "another touch point does not resize");
    pointer(handle("se"), "pointerdown", 0, 0);
    pointer(handle("se"), "pointermove", -5, -5);
    pointer(handle("se"), "pointerup", -5, -5);
    assert.deepStrictEqual(rect(), [462, 8, 220, 474]);

    resizeLayout(300, 200);
    assert.deepStrictEqual(rect(), [72, 8, 220, 184], "small views shrink and shift the card");
    resizeLayout(700, 500);
    assert.deepStrictEqual(rect(), [462, 8, 220, 474], "larger views restore the preferred geometry");

    document.getElementById("sideToggle").click();
    assert(layout.classList.contains("side-collapsed"));
    assert.strictEqual(view.getState().sideCollapsed, true);
    document.getElementById("sideToggle").click();
    assert(!layout.classList.contains("side-collapsed"));
    mode.click();
    assert(!layout.classList.contains("panel-floating"));
    assert.strictEqual(pane.style.cssText, "", "docking drops the card geometry from the sidebar");
    assert.strictEqual(view.getState().panelMode, "docked");
    assert.strictEqual(view.getState().valuePanel.w, 220, "the card geometry is kept for later");
    pointer(head, "pointerdown", 100, 50);
    assert(!pane.classList.contains("dragging"), "the docked title bar does not drag");
    mode.click();
    assert.strictEqual(view.getState().panelMode, "floating");
    assert.deepStrictEqual(rect(), [462, 8, 220, 474], "floating again restores the card");

    // Wide localized curve buttons raise the minimum so that row (8px padding each side) never wraps.
    for (const button of pane.querySelectorAll(".side-curve-tools button"))
        button.getBoundingClientRect = () => ({ width: 75, height: 20 });
    resizeLayout(700, 500);
    assert.deepStrictEqual(rect(), [376, 8, 316, 474], "the card widens to fit its button row");
    pointer(handle("w"), "pointerdown", 0, 0);
    pointer(handle("w"), "pointermove", 500, 0);
    pointer(handle("w"), "pointerup", 500, 0);
    assert.strictEqual(view.getState().valuePanel.w, 316, "resizing stops at the button row width");

    view.assertHealthy();
} finally {
    floatingView.close();
}
console.log("Live-watch floating value card tests passed");

const restoredView = render(getLiveWatchContent({}, "en"), {
    panelMode: "floating",
    valuePanel: { x: 40, y: 60, w: 320, h: 200, dockRight: false, dockBottom: true }
});
try {
    const { document } = restoredView;
    const pane = document.getElementById("valuePane");
    document.getElementById("layout").getBoundingClientRect = () => ({ width: 800, height: 500 });
    restoredView.window.eval("panelLayout").apply();
    assert.deepStrictEqual(
        ["left", "top", "width", "height"].map((name) => parseFloat(pane.style[name])),
        [40, 292, 320, 200],
        "restore saved geometry and bottom docking"
    );
    restoredView.assertHealthy();
} finally {
    restoredView.close();
}
console.log("Live-watch floating value card state restore passed");

const columnsView = render(getLiveWatchContent({}, "en"), {});
try {
    const { document, window } = columnsView;
    const items = ["first", "tree", "third", "fourth", "fifth"].map((name, index) => ({
        name,
        address: 0x20000000 + index * 4,
        type: "u32",
        size: 4
    }));
    Object.assign(items[1], {
        isComposite: true,
        typeName: "Settings",
        compositeLayout: {
            kind: "struct",
            members: [{ name: "gain", offset: 0, byteSize: 4, watchType: "u32" }]
        }
    });
    let paneWidth = 520;
    document.getElementById("valuePane").getBoundingClientRect = () => ({ width: paneWidth, height: 400 });
    columnsView.send({ type: "watchList", items });
    const box = document.getElementById("vars");
    const names = (container) =>
        Array.from(
            container.querySelectorAll(".var-card"),
            (card) => card.querySelector(".var-name, .comp-name").textContent
        );
    const stacks = Array.from(box.children);
    assert.deepStrictEqual(names(stacks[0]), ["first", "third", "fifth"]);
    assert.deepStrictEqual(names(stacks[1]), ["tree", "fourth"]);
    const first = stacks[0].children[0];
    const third = stacks[0].children[1];
    const tree = stacks[1].children[0];
    const fourth = stacks[1].children[1];
    tree.querySelector(".comp-head").click();
    assert(tree.classList.contains("open"));
    assert.deepStrictEqual(Array.from(box.children), stacks, "expansion does not rebuild either column");
    assert.strictEqual(first.nextElementSibling, third, "the next left card follows the scalar directly");
    const focus = third.querySelector(".curve-toggle");
    focus.focus();
    box.scrollTop = 40;
    const resize = (width) => {
        paneWidth = width;
        window.dispatchEvent(new window.Event("resize"));
    };
    resize(479);
    assert.deepStrictEqual(
        names(box),
        items.map((item) => item.name),
        "single-column DOM follows watch order"
    );
    assert(!box.querySelector(".var-column"));
    assert.strictEqual(document.activeElement, focus, "keep focus while moving the same card nodes");
    assert.strictEqual(box.scrollTop, 40);
    assert(tree.classList.contains("open"), "responsive changes preserve manual tree expansion");
    resize(480);
    assert.strictEqual(box.querySelectorAll(".var-column").length, 2, "wide cards show two columns");
    assert.strictEqual(first.nextElementSibling, third);
    assert.strictEqual(document.activeElement, focus);
    document.getElementById("sideToggle").click();
    resize(0);
    assert.strictEqual(box.querySelectorAll(".var-column").length, 2, "a collapsed card keeps its columns");
    paneWidth = 300;
    document.getElementById("sideToggle").click();
    assert(!box.querySelector(".var-column"), "showing the card rearranges it for its width");
    resize(1200);
    assert.strictEqual(box.querySelectorAll(".var-column").length, 2);
    resize(300);
    assert.deepStrictEqual(
        names(box),
        items.map((item) => item.name)
    );
    assert(!box.querySelector(".var-column"));
    resize(600);
    columnsView.send({ type: "chartValues", samples: [{ name: "first", value: 7, t: 1000 }] });
    assert.strictEqual(first.querySelector(".var-value").textContent, "7", "moved value cells still update");
    fourth.querySelector(".remove").click();
    assert.deepStrictEqual(names(box.children[0]), ["first", "third", "fifth"], "removal keeps other cards in place");
    assert.deepStrictEqual(names(box.children[1]), ["tree"]);
    columnsView.send({ type: "watchList", items: [] });
    assert(box.querySelector(".empty"));
    assert(!box.classList.contains("independent-columns"));
    assert(!box.querySelector(".var-column"));
    resize(400);
    columnsView.assertHealthy();
} finally {
    columnsView.close();
}
console.log("Independent variable columns, responsive order, focus and live updates passed");

const xrdapNoticeView = render(getLiveWatchContent({}, "zh"), {});
try {
    const { document } = xrdapNoticeView;
    const sideNotice = document.getElementById("sideNotice");
    assert.strictEqual(sideNotice.parentElement, document.getElementById("valuePane"));
    assert.strictEqual(sideNotice.hidden, true);
    const makeItems = (count) =>
        Array.from({ length: count }, (_, index) => ({
            name: `sig_${index}`,
            address: 0x20000000 + index * 4,
            type: "u32",
            size: 4
        }));
    // Without XR-DAP, >32 items do not show the XR-DAP limit notice.
    xrdapNoticeView.send({ type: "watchList", items: makeItems(35) });
    assert.strictEqual(sideNotice.hidden, true);
    // When XR-DAP is connected, >32 items show the unified warning card inside the variable sidebar.
    xrdapNoticeView.send({ type: "liveStatus", running: false, xrdapAvailable: true });
    assert.strictEqual(sideNotice.hidden, false);
    const card = sideNotice.querySelector('.notice--warning[data-notice-id="xrdap-limit"]');
    assert(card, "expected unified warning notice card for XR-DAP limit");
    assert(card.textContent.includes("32"));
    assert(!card.querySelector(".notice-close"), "state-driven limit notice is not manually dismissible");
    // Language switching updates the sidebar notice in place.
    xrdapNoticeView.send({ type: "setLang", lang: "en" });
    assert(sideNotice.textContent.includes("XR-DAP hardware sampling supports up to 32 items"));
    // Dropping back to <=32 items clears the notice.
    xrdapNoticeView.send({ type: "watchList", items: makeItems(32) });
    assert.strictEqual(sideNotice.hidden, true);
    // Active XR-DAP overflow (e.g. combined with sidebar items or custom max) also triggers the notice.
    xrdapNoticeView.send({
        type: "liveStatus",
        running: true,
        backend: "xrdap",
        xrdapMaxItems: 32,
        xrdapOverflowCount: 2
    });
    assert.strictEqual(sideNotice.hidden, false);
    xrdapNoticeView.send({
        type: "liveStatus",
        running: true,
        backend: "xrdap",
        xrdapMaxItems: 32,
        xrdapOverflowCount: 0
    });
    assert.strictEqual(sideNotice.hidden, true);
    xrdapNoticeView.assertHealthy();
} finally {
    xrdapNoticeView.close();
}
console.log("XR-DAP 32-item sidebar notice passed");
