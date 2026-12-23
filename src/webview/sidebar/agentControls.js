"use strict";
(function (root, factory) {
    if (typeof module === "object" && module.exports) module.exports = factory();
    else root.EmberProbeAgentControls = factory();
})(globalThis, function () {
    function create({ document, api, state, setNotice, t }) {
        const control = document.getElementById("agentFullAccess");
        const error = document.getElementById("agentPermissionError");
        const access = document.getElementById("agentWorkspaceAccess");
        state.agentAccess = null;
        state.agentAccessBusy = false;
        state.agentPermissions = { fullAccess: false, available: false };
        function updateAccess() {
            access.classList.toggle("status-ready", !!state.agentAccess);
            access.setAttribute("aria-checked", String(state.agentAccess?.enabled === true));
            access.disabled = !state.agentAccess || !state.agentPermissions.available || state.agentAccessBusy;
        }
        access.onclick = () => {
            if (access.disabled || !api) return;
            state.agentAccessBusy = true;
            access.classList.add("animate");
            updateAccess();
            api.postMessage({
                type: "executeCommand",
                cmd: state.agentAccess.enabled ? "mcu-vscode.disableAgentAccess" : "mcu-vscode.enableAgentAccess"
            });
        };
        function commandFinished(message) {
            if (!["mcu-vscode.enableAgentAccess", "mcu-vscode.disableAgentAccess"].includes(message.cmd)) return;
            state.agentAccessBusy = false;
            updateAccess();
        }
        control.onclick = () => {
            if (control.disabled || !api) return;
            control.disabled = true;
            api.postMessage({ type: "setAgentFullAccess", enabled: !state.agentPermissions.fullAccess });
        };
        const receive = (message) => {
            state.agentPermissions = { fullAccess: message.fullAccess === true, available: message.available === true };
            control.setAttribute("aria-checked", String(state.agentPermissions.fullAccess));
            control.disabled = !state.agentPermissions.available || message.busy === true;
            error.textContent = message.error || "";
            error.hidden = !message.error;
            updateAccess();
        };
        const localized = (tag, key, className) => {
            const element = document.createElement(tag);
            element.className = className || "";
            element.setAttribute("data-i18n", key);
            element.textContent = t(key);
            return element;
        };
        function clientRow(item, busy) {
            const row = document.createElement("div");
            row.className = `mcp-client mcp-client-${item.state}`;
            row.dataset.client = item.client;
            const icon = globalThis.EmberProbeMcpClientIcons?.createIcon(document, item.client);
            const copy = document.createElement("span");
            copy.className = "row-copy";
            const status = localized("small", `mcp.state.${item.state}`);
            status.title = item.error || item.files.join("\n");
            const name = localized("span", `mcp.client.${item.client}`, "mcp-client-name");
            name.id = `mcpClient-${item.client}`;
            name.setAttribute("data-i18n-title", `mcp.client.${item.client}`);
            name.title = name.textContent;
            copy.append(name, status);
            if (icon) row.append(icon);
            row.append(copy);
            for (const action of item.actions) {
                const button = localized("button", `mcp.action.${action}`, "mini agent-install");
                button.type = "button";
                button.dataset.action = action;
                button.disabled = busy;
                button.setAttribute("aria-describedby", `mcpClient-${item.client}`);
                button.onclick = () => {
                    state.mcpClients.busy = item.client;
                    for (const other of document.querySelectorAll("#mcpClientList button")) other.disabled = true;
                    api?.postMessage({ type: "mcpClientAction", client: item.client, action });
                };
                row.append(button);
            }
            return row;
        }
        function renderClients(message) {
            const { clients = [], busy = "", error: failure = "" } = message;
            state.mcpClients = { clients, busy };
            const list = document.getElementById("mcpClientList");
            const scrollTop = list.scrollTop;
            list.replaceChildren(...clients.map((item) => clientRow(item, !!busy)));
            list.scrollTop = scrollTop;
            const failed = document.getElementById("mcpClientError");
            failed.textContent = failure;
            failed.hidden = !failure;
        }
        const checkConnection = document.getElementById("mcpCheckConnection");
        function renderConnection({ state: result, toolCount }) {
            const checking = result === "checking";
            checkConnection.disabled = checking;
            setNotice("mcp", "mcp-connection", {
                level: checking ? "info" : result === "connected" ? "success" : "error",
                text: { key: `mcp.connection.${result}`, params: { count: toolCount } },
                busy: checking
            });
        }
        checkConnection.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!api || checkConnection.disabled) return;
            document.getElementById("mcpClientsSection").open = true;
            renderConnection({ state: "checking" });
            api.postMessage({ type: "checkMcpConnection" });
        };
        function renderAccess(message) {
            refresh();
            state.agentAccess = message ? { enabled: message.enabled === true } : null;
            updateAccess();
        }
        const refresh = () => api?.postMessage({ type: "getAgentPermissions" });
        const card = document.getElementById("agentConfigSection");
        // Client configuration changes outside the editor, so it is read again whenever the card can be seen.
        const refreshClients = () => {
            if (card.open) api?.postMessage({ type: "getMcpClients" });
        };
        card.addEventListener("toggle", refreshClients);
        document.defaultView.addEventListener("focus", () => {
            refresh();
            refreshClients();
        });
        refresh();
        api?.postMessage({ type: "getMcpClients" });
        const routes = { agentPermissions: receive, mcpClients: renderClients, mcpConnection: renderConnection };
        return { routes, renderAccess, commandFinished };
    }
    return { create };
});
