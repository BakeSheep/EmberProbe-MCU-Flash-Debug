"use strict";

(() => {
    const link = document.getElementById("install-open");
    if (!link) return;
    const target = link.getAttribute("href");
    if (!target || !target.startsWith("vscode:extension/")) return;
    // Skip automatic custom-protocol navigation on mobile devices where desktop VS Code is absent.
    const mobile =
        /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "") ||
        (window.matchMedia?.("(hover: none) and (pointer: coarse)").matches ?? false);
    const store = document.querySelector(".install-actions a:nth-child(2)");
    if (mobile) {
        link.classList.remove("primary");
        store.classList.add("primary");
        link.before(store);
        return;
    }
    const heading = document.querySelector("h1");
    heading.textContent = heading.dataset.attempt;
    link.click();
})();
