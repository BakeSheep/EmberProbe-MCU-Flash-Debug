/*
 * Injected into every generated webview page (sidebar / live watch) before the
 * real renderer scripts run. It provides the small slice of the VS Code webview
 * API that the renderers use and forwards commands to the mock host page.
 */
(function () {
    "use strict";

    var persisted = {};

    function updateConfiguration({ rows, firmware, notSelected }) {
        for (const [command, item] of Object.entries(rows)) {
            const node = document.querySelector(`[data-command="${command}"] .row-copy > small`);
            if (!node) continue;
            node.textContent = item.value || notSelected;
            node.title = item.title;
            if (item.value) delete node.dataset.i18n;
            else node.dataset.i18n = "common.notSelected";
        }
        const card = document.querySelector(".cubemx-config-row");
        if (!card) return;
        const label = card.querySelector(".cubemx-firmware-label");
        label.dataset.i18n = label.dataset.i18nTitle = firmware.labelKey;
        label.textContent = label.title = firmware.label;
        const pack = card.querySelector(".cubemx-package");
        if (pack) {
            pack.hidden = firmware.hidden === true;
            pack.title = [firmware.vendor, firmware.name].filter(Boolean).join("::");
            pack.querySelector(".cubemx-package-name").textContent = firmware.name;
            pack.querySelector(".cubemx-current-version").textContent = firmware.versions.join(", ");
        }
    }

    window.addEventListener("message", function (event) {
        if (event.source !== window.parent || !event.data) return;
        if (event.data.type === "mockConfiguration") return updateConfiguration(event.data);
        if (event.data.type !== "mockDebugPending") return;
        if (event.data.busy) {
            const status = document.getElementById("statusText");
            const flashStatus = document.getElementById("flashStatus");
            const statusDot = document.getElementById("statusDot");
            if (status && event.data.text) status.textContent = event.data.text;
            if (flashStatus) flashStatus.dataset.state = "busy";
            if (statusDot) statusDot.className = "status-dot";
        }
    });

    // These frames are standalone browser documents in the simulation. Keep the shared VS Code
    // renderers untouched and retain their controls, listeners, titles and dynamic ARIA state.
    function includeCaption(button) {
        const label = document.createElement("span");
        label.id = button.id + "Caption";
        label.hidden = true;
        const sync = () => {
            label.textContent = button.textContent.replace(/^[‹›]\s*/, "");
        };
        sync();
        new MutationObserver(sync).observe(button, { childList: true });
        button.after(label);
        button.setAttribute("aria-labelledby", label.id + " " + button.id);
    }

    document.addEventListener("DOMContentLoaded", function () {
        const page = readMeta("data-mock-page");
        if (page === "sidebar") {
            includeCaption(document.getElementById("langToggle"));
            const title = document.querySelector(".toolbar strong");
            title.setAttribute("role", "heading");
            title.setAttribute("aria-level", "1");
            const main = document.createElement("main");
            const header = document.querySelector(".toolbar");
            header.after(main);
            while (main.nextElementSibling && main.nextElementSibling.tagName !== "SCRIPT")
                main.append(main.nextElementSibling);

            // Keep the action buttons available even while the disclosure is collapsed.
            const probes = document.getElementById("probeConfig");
            probes.after(probes.querySelector(".probe-more-actions"));

            // On first entry into the nested sidebar Firefox can focus the document instead
            // of the clicked search field. Leave existing focus and text selections intact.
            const search = document.getElementById("varSearch");
            search.addEventListener("click", () => {
                if (document.activeElement === document.body) search.focus({ preventScroll: true });
            });
        }
        if (page === "livewatch") {
            const bar = document.querySelector(".top");
            bar.setAttribute("role", "banner");
            const title = document.createElement("h1");
            title.className = "sr-only";
            title.textContent = document.title;
            bar.prepend(title);
            const search = document.getElementById("addName");
            search.setAttribute("aria-label", search.placeholder);

            // Include the visible captions alongside the localized actions. The renderer updates
            // the time label and the buttons' own aria-labels when their state changes.
            includeCaption(document.getElementById("sideToggle"));
            const windowLabel = document.querySelector("#timeWindowTrigger .time-window-label");
            windowLabel.id = "mockWindowLabel";
            windowLabel.parentElement.setAttribute("aria-labelledby", "timeWindowTrigger mockWindowLabel");
        }
    });

    function readMeta(name) {
        var value = document.body && document.body.getAttribute(name);
        return value || "";
    }

    window.acquireVsCodeApi = function acquireVsCodeApi() {
        return {
            postMessage: function postMessage(message) {
                try {
                    window.parent.postMessage(
                        {
                            __emberprobeMock: true,
                            page: readMeta("data-mock-page"),
                            lang: readMeta("data-mock-lang"),
                            message: message
                        },
                        "*"
                    );
                } catch (error) {
                    /* The mock shell is optional; ignore detached frames. */
                }
            },
            getState: function getState() {
                return persisted;
            },
            setState: function setState(next) {
                persisted = next && typeof next === "object" ? next : {};
            }
        };
    };
})();
