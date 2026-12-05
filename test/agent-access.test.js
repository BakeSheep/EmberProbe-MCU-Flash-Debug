"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { loadProvider } = require("./helpers/load-provider");
const { AgentService } = require("../src/services/agentService");

function createProvider({ trusted = true, folders = ["/work"] } = {}) {
    const workspace = { isTrusted: trusted, workspaceFolders: folders.map((fsPath) => ({ uri: { fsPath } })) };
    const Provider = loadProvider({ workspace, window: {} });
    const provider = Object.create(Provider.prototype);
    const state = new Map();
    const posts = [];
    const events = { starts: 0, stops: 0 };
    Object.assign(provider, {
        _bridgeRegistry: {},
        _context: {
            workspaceState: { get: (key) => state.get(key), update: async (key, value) => state.set(key, value) }
        },
        _agentService: Object.assign(Object.create(AgentService.prototype), {
            start: async () => events.starts++,
            stop: async () => events.stops++
        }),
        _webviewView: { webview: { postMessage: (message) => posts.push(message) } }
    });
    return { provider, state, posts, events, workspace };
}

(async () => {
    await scenario("Start and stop Agent access from an explicit workspace choice", async () => {
        const { provider, state, posts, events } = createProvider();
        await provider._syncAgentBridge();
        assert.deepStrictEqual(events, { starts: 0, stops: 1 });
        assert.deepStrictEqual(posts.at(-1), { type: "agentAccess", enabled: false });
        await provider.setAgentAccess("enabled");
        assert.strictEqual(state.get("emberprobe.agentAccess"), "enabled");
        assert.deepStrictEqual(posts.at(-1), { type: "agentAccess", enabled: true });
        assert.deepStrictEqual(events, { starts: 1, stops: 1 });
        await provider.setAgentAccess("disabled");
        assert.strictEqual(state.get("emberprobe.agentAccess"), "disabled");
        assert.deepStrictEqual(events, { starts: 1, stops: 2 });
    });

    await scenario("An explicit disable wins over the VS Code MCP trust handshake", async () => {
        const { provider, state, events, workspace } = createProvider();
        assert.strictEqual(provider._mcpAvailable(), true);
        await provider._requestMcpBridge();
        assert.strictEqual(events.starts, 1);
        await provider.setAgentAccess("disabled");
        assert.strictEqual(provider._mcpAvailable(), false);
        await provider._requestMcpBridge();
        assert.deepStrictEqual(events, { starts: 1, stops: 2 });
        state.clear();
        workspace.workspaceFolders = [];
        assert.strictEqual(provider._mcpAvailable(), false);
    });

    await scenario("Require workspace trust even for an explicit grant", async () => {
        const { provider, events, posts } = createProvider({ trusted: false });
        await provider.setAgentAccess("enabled");
        assert.strictEqual(provider._mcpAvailable(), false);
        assert.strictEqual(provider._agentService.accessState, "untrusted");
        assert.deepStrictEqual(events, { starts: 0, stops: 1 });
        assert.deepStrictEqual(posts.at(-1), { type: "agentAccess", enabled: false });
    });
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
