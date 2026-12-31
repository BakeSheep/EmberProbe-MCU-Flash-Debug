"use strict";

const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const { AgentService } = require("../src/services/agentService");
const { createFixture } = require("./helpers/service-fixture");
(async () => {
    const fixture = createFixture();
    const { temp } = fixture;
    try {
        class FakeBridge {
            constructor(workspace, handler) {
                this.workspace = workspace;
                this.handler = handler;
                this.stopped = false;
            }
            async start() {
                return { workspace: this.workspace };
            }
            async stop() {
                this.stopped = true;
            }
        }
        const agent = new AgentService({
            Bridge: FakeBridge,
            workspaceProvider: () => temp,
            onAudit: (entry) => audit.push(entry),
            handlers: {
                "config.get": async () => ({ ok: true }),
                "chip.read": async () => ({
                    core: "Cortex-M4",
                    warnings: [{ code: "TARGET_IDENTITY_ALL_ZERO" }],
                    pc: "0x1",
                    secret: "hidden"
                })
            }
        });
        const audit = [];
        assert.strictEqual(agent.isStarted(), false, "constructing the service must not create/start a bridge");
        assert.deepStrictEqual(await agent.call("config.get", { secret: "value" }, { channel: "mcp", client: "c/1" }), {
            ok: true
        });
        // Auditing records only channel, client, method and result code, never parameter values
        assert.deepStrictEqual(audit, [{ channel: "mcp", client: "c/1", method: "config.get", code: "OK" }]);
        await assert.rejects(agent.call("missing"));
        assert.deepStrictEqual(audit[1], { channel: "", client: "", method: "missing", code: "METHOD_NOT_FOUND" });
        assert.ok(!JSON.stringify(audit).includes("value"));
        assert.deepStrictEqual(await agent.call("config.get"), { ok: true });
        assert.equal((await agent.call("chip.read", {})).warnings[0].code, "TARGET_IDENTITY_ALL_ZERO");
        assert.deepStrictEqual(await agent.call("chip.read", { sections: ["runtime"] }), { pc: "0x1" });
        const capabilities = await agent.call("capabilities");
        assert.deepStrictEqual(capabilities.methods, ["config.get", "chip.read"]);
        await assert.rejects(
            () => agent.call("missing"),
            (error) => error.code === "METHOD_NOT_FOUND"
        );
        await assert.rejects(agent.call("config.get", {}, { channel: "skill" }), { code: "AGENT_SKILLS_RETIRED" });
        assert.strictEqual(audit.at(-1).code, "AGENT_SKILLS_RETIRED");
        assert.deepStrictEqual(await agent.start(), { workspace: temp });
        assert.strictEqual(agent.isStarted(), true);
        const bridge = agent.bridge;
        await agent.stop();
        assert.strictEqual(bridge.stopped, true);
        assert.strictEqual(agent.isStarted(), false);
    } finally {
        fixture.dispose();
    }

    await scenario("Reject calls and startup in untrusted workspaces", async () => {
        let attemptedWrites = 0;
        const untrusted = new AgentService({
            isTrusted: () => false,
            handlers: {
                write: () => {
                    attemptedWrites++;
                }
            }
        });
        await assert.rejects(untrusted.call("write"), { code: "WORKSPACE_UNTRUSTED" });
        await assert.rejects(untrusted.start(), { code: "WORKSPACE_UNTRUSTED" });
        assert.strictEqual(attemptedWrites, 0);
    });

    await scenario("Refuse calls and restarts once shutdown closes the service", async () => {
        let reads = 0;
        const closing = new AgentService({
            handlers: { "variables.read": () => reads++ }
        });
        closing.close();
        await assert.rejects(closing.call("variables.read"), { code: "EXTENSION_SHUTTING_DOWN" });
        await assert.rejects(closing.start(), { code: "EXTENSION_SHUTTING_DOWN" });
        assert.strictEqual(reads, 0, "no handler runs after shutdown begins");
        assert.strictEqual(closing.isStarted(), false);
    });
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
