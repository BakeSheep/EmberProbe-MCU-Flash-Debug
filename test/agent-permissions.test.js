"use strict";
const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { AgentPermissions, FULL_ACCESS_KEY } = require("../src/services/agentPermissions");
const { createSidebarHandler } = require("../src/controllers/sidebarRoutes");
const { createAgentRoutes } = require("../src/services/agentRoutes");
const { ConfigurationStore } = require("../src/services/configurationStore");

(async () => {
    const state = new Map();
    let available = true,
        channel = false,
        starts = 0,
        saveFails = false;
    const options = {
        storage: {
            get: (key, fallback) => (state.has(key) ? state.get(key) : fallback),
            update: async (key, value) => {
                if (saveFails) throw new Error("save failed");
                state.set(key, value);
            }
        },
        available: () => available,
        channelEnabled: () => channel,
        enableChannel: async () => {
            starts++;
            channel = true;
        }
    };
    const permissions = new AgentPermissions(options);
    await scenario("Grant, restore and revoke full access only in an available workspace", async () => {
        assert.strictEqual(permissions.isAllowed(), false);
        assert.strictEqual((await permissions.setEnabled(true)).fullAccess, true);
        assert.strictEqual(starts, 1);
        assert.strictEqual(state.get(FULL_ACCESS_KEY), true);
        assert.strictEqual(new AgentPermissions(options).isAllowed(), true);
        available = false;
        assert.strictEqual(permissions.isAllowed(), false);
        await assert.rejects(permissions.setEnabled(true), { code: "WORKSPACE_UNTRUSTED" });
        available = true;
        channel = false;
        assert.strictEqual(permissions.isAllowed(), false);
        channel = true;
        await permissions.setEnabled(false);
        assert.strictEqual(permissions.isAllowed(), false);
        assert.strictEqual(channel, true, "revoking full access preserves ordinary Agent access");
        await assert.rejects(permissions.setEnabled("true"), { code: "INVALID_PARAMS" });
        saveFails = true;
        await assert.rejects(permissions.setEnabled(true), /save failed/);
        assert.strictEqual(permissions.isAllowed(), false);
        saveFails = false;
    });
    await scenario(
        "Concurrent toggles cannot race a grant and workspace trust is rechecked after channel startup",
        async () => {
            const start = options.enableChannel;
            let resume;
            options.enableChannel = () =>
                new Promise((resolve) => {
                    resume = resolve;
                });
            const pending = permissions.setEnabled(true);
            assert.strictEqual(permissions.status().busy, true);
            await assert.rejects(permissions.setEnabled(false), { code: "AGENT_PERMISSIONS_BUSY" });
            available = false;
            resume();
            await assert.rejects(pending, { code: "WORKSPACE_UNTRUSTED" });
            assert.strictEqual(permissions.isAllowed(), false);
            assert.strictEqual(permissions.status().busy, false);
            available = true;
            options.enableChannel = start;
        }
    );
    await scenario(
        "Sidebar route returns authoritative state on success and failure; Bridge cannot grant access",
        async () => {
            const posts = [];
            const host = { _agentPermissions: permissions };
            const handler = createSidebarHandler(
                host,
                { webview: { postMessage: (message) => posts.push(message) } },
                {}
            );
            await handler({ type: "getAgentPermissions" });
            assert.strictEqual(posts.at(-1).fullAccess, false);
            await handler({ type: "setAgentFullAccess", enabled: true });
            assert.strictEqual(posts.at(-1).fullAccess, true);
            await handler({ type: "setAgentFullAccess", enabled: "false" });
            assert.strictEqual(posts.at(-1).fullAccess, true);
            assert.match(posts.at(-1).error, /boolean/);
            assert.strictEqual(createAgentRoutes(host)["setAgentFullAccess"], undefined);
            const config = new ConfigurationStore({
                vscode: { workspace: { getConfiguration: () => ({}) } },
                context: { workspaceState: options.storage },
                cacheKeys: {}
            });
            await assert.rejects(config.update({ agentFullAccess: true }), { code: "UNSUPPORTED_CONFIG" });
            await assert.rejects(config.update({ "emberprobe.agentFullAccess": true }), { code: "UNSUPPORTED_CONFIG" });
            await permissions.setEnabled(false);
        }
    );
    await scenario(
        "Unified AgentAuthorizationPolicy governs all five authorization services consistently",
        async () => {
            const { AgentAuthorizationPolicy } = require("../src/services/agentAuthorizationPolicy");
            const { FlashAuthorization } = require("../src/flashAuthorization");
            const { WriteAuthorization } = require("../src/writeAuthorization");
            const { PeripheralWriteAuthorization } = require("../src/peripheralWriteAuthorization");
            const { RttInputAuthorization } = require("../src/rttInputAuthorization");
            const { CubeMxAuthorization } = require("../src/cubemxAuthorization");

            let trusted = true;
            let enabled = true;
            let full = true;
            const policy = new AgentAuthorizationPolicy({
                isTrusted: () => trusted,
                isAgentEnabled: () => enabled,
                isFullAccess: () => full
            });
            const storage = { get: () => undefined, update: async () => {} };
            const flashAuth = new FlashAuthorization({ storage, policy });
            const writeAuth = new WriteAuthorization(storage, { policy });
            const peripheralAuth = new PeripheralWriteAuthorization({ policy });
            const rttAuth = new RttInputAuthorization(storage, { policy });
            const cubeAuth = new CubeMxAuthorization(storage, { policy });

            const flashPlan = {
                operation: "flash.execute",
                elf: { path: "/ws/app.elf", sha256: "a".repeat(64) },
                target: "target/stm32f4x.cfg",
                probe: "interface/stlink.cfg",
                probeSerial: "SER01",
                openocd: "openocd"
            };
            const writePlan = {
                elfResult: { elf: { path: "/ws/app.elf", sha256: "a".repeat(64) } },
                connection: { probe: "stlink.cfg", target: "stm32f4x.cfg", probeSerial: "SER01", transport: "swd" },
                items: [{ name: "g", address: 0x20000000, type: "u32", size: 4, bytes: Buffer.alloc(4), value: 1 }]
            };
            const rttPlan = { identity: "id1", trust: { channel: 0 }, anonymous: false, preview: {} };
            const cubePlan = { identity: "id1", trust: { ioc: "/ws/a.ioc" } };

            assert.strictEqual(flashAuth.isFullyAllowed(flashPlan), true);
            assert.strictEqual(writeAuth.authorize(writePlan, {}).mode, "full");
            assert.strictEqual(peripheralAuth.request({ svd: {}, items: [] }).mode, "full");
            assert.strictEqual(rttAuth.request(rttPlan).mode, "full");
            assert.strictEqual(cubeAuth.request(cubePlan).mode, "full");

            full = false;
            const peripheralPlan = { svd: {}, items: [] };
            const actions = [
                (id) => flashAuth.authorize(flashPlan, id),
                (id) => writeAuth.authorize(writePlan, { confirmationId: id }).response,
                (id) => (id ? peripheralAuth.authorize(peripheralPlan, id) : peripheralAuth.request(peripheralPlan)),
                (id) => (id ? rttAuth.authorize(rttPlan, id) : rttAuth.request(rttPlan)),
                (id) => (id ? cubeAuth.authorize(cubePlan, id) : cubeAuth.request(cubePlan))
            ];
            for (const code of ["WORKSPACE_UNTRUSTED", "AGENT_ACCESS_DISABLED"]) {
                const ids = actions.map((fn) => fn().confirmationId);
                assert.ok(ids.every(Boolean));
                trusted = code !== "WORKSPACE_UNTRUSTED";
                enabled = code !== "AGENT_ACCESS_DISABLED";
                assert.strictEqual(flashAuth.isFullyAllowed(flashPlan), false);
                actions.forEach((fn, i) => {
                    assert.throws(() => fn(ids[i]), { code });
                    assert.throws(() => fn(), { code });
                });
                trusted = enabled = true;
            }
        }
    );
    console.log("Workspace Agent full-access grants, revocation and UI-only authorization passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
