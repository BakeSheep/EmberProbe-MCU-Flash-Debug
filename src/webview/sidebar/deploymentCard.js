"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeDeploymentCard = factory();
})(globalThis, function () {
    function create({ api, uiState, setNotice, clearNotice }) {
        const openocd = globalThis.EmberProbeOpenocdCard?.create({ api, uiState, setNotice, clearNotice });
        function onStatus(m) {
            uiState.deployment = m;
            api?.setState?.(uiState);
            const action = (key, action) => ({ label: { key }, message: { type: "deploymentAction", action } });
            const plan = m.plan;
            setNotice("flash", "deployment", {
                level: m.error ? "error" : "info",
                title: { key: "deployment.title" },
                text:
                    m.error ||
                    (plan
                        ? `${plan.profile}: ${plan.images.map((image) => image.id + " " + image.ranges.map((range) => range.address).join(", ")).join("; ")} → ${plan.startup.mode}`
                        : { key: "deployment.legacy" }),
                actions: [
                    action("deployment.choose", "select"),
                    action("deployment.refresh", "refresh"),
                    ...(m.selected
                        ? [
                              action("deployment.application", "application"),
                              action("deployment.all", "all"),
                              action("deployment.open", "open")
                          ]
                        : [])
                ],
                dismissible: false
            });
        }
        return {
            routes: {
                openocdStatus: (message) => openocd?.onStatus(message),
                deploymentStatus: onStatus
            },
            render: () => {
                openocd?.render();
                if (uiState.deployment) onStatus(uiState.deployment);
            }
        };
    }
    return { create };
});
