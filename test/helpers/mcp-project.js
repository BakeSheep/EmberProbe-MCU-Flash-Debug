"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { scenario } = require("./scenario");
const { loadModule } = require("./load-module");

module.exports = async function projectFlow({ base, connect, startBridge, elfFile, sha256 }) {
    await scenario(
        "Sync workspace buffers and ELF index after external build, then configure, flash and attach using one stable workspaceId",
        async () => {
            const directory = path.join(base, "new-project");
            fs.mkdirSync(directory, { recursive: true });
            const elf = path.join(directory, "build", "demo.elf");

            let preflights = 0;
            const { createServer } = loadModule("src/mcp/server.js", {
                "../hardware/flashCommon": {
                    ...require("../../src/hardware/flashCommon"),
                    preflight: async ({ workspace }) => {
                        preflights++;
                        assert.equal(workspace, directory);
                        return {
                            ready: true,
                            elf,
                            elfSha256: sha256(fs.readFileSync(elf)),
                            target: "target/stm32f4x.cfg",
                            probe: "interface/stlink.cfg",
                            sources: {},
                            notes: []
                        };
                    }
                }
            });

            const clock = new (require("./fake-clock").FakeClock)();
            clock.time = Date.UTC(2099, 0, 1);
            let expiresAt;
            let configRev = 0;
            let backendGeneration = 1;
            const stateVersion = () => ({
                configRev,
                elfSha256: fs.existsSync(elf) ? sha256(fs.readFileSync(elf)) : null,
                backendGeneration,
                debugStopEpoch: 0
            });
            const bridge = await startBridge(directory, {
                "workspace.status": () => ({
                    overview: { workspace: "new-project", mcu: "stm32f4x.cfg", fullAccess: false },
                    stateVersion: stateVersion()
                }),
                "workspace.sync": (p) => {
                    if (p.refreshElf && !fs.existsSync(elf)) {
                        fs.mkdirSync(path.dirname(elf), { recursive: true });
                        fs.copyFileSync(elfFile, elf);
                    }
                    return {
                        saved: !!p.saveDocuments,
                        refreshed: !!p.refreshElf,
                        elf: "build/demo.elf",
                        stateVersion: stateVersion()
                    };
                },
                "workspace.config": (p) => {
                    assert.equal(p.elf, "build/demo.elf");
                    configRev++;
                    return { updated: ["elf"], stateVersion: stateVersion() };
                },
                "probe.list": () => ({ devices: [{ id: "simulated-device" }] }),
                "probe.select": (p) => {
                    assert.equal(p._expectedSelection, undefined, "stable workspaceId never sends _expectedSelection");
                    assert.equal(p.deviceId, "simulated-device");
                    backendGeneration++;
                    return { selected: true, stateVersion: stateVersion() };
                },
                "flash.authorize": (p) => ({
                    confirmationRequired: true,
                    confirmationId: "once-1",
                    expiresAt,
                    elfSha256: p.elfSha256
                }),
                "flash.execute": (p) => {
                    assert.equal(p._expectedSelection, undefined);
                    assert.equal(p.confirmationId, "once-1");
                    assert.equal(p.elfSha256, sha256(fs.readFileSync(elf)));
                    return {
                        code: 0,
                        verified: true,
                        commands: ["internal openocd script"],
                        lines: ["** Programming Finished **"],
                        stateVersion: stateVersion()
                    };
                },
                "debug.start": (p) => {
                    assert.equal(p.attach, true);
                    return { attached: true };
                }
            });

            const { client, elicitations } = await connect({
                factory: createServer,
                elicitation: true,
                answer: () => ({ action: "accept", content: { decision: "once" } })
            });
            try {
                const call = async (name, args) => {
                    const r = await client.callTool({ name, arguments: args });
                    assert.ok(!r.isError, JSON.stringify(r.structuredContent));
                    return r.structuredContent;
                };
                const listed = await call("workspace_list", {});
                const target = listed.workspaces.find((w) => w.name === "new-project");
                assert.ok(target?.workspaceId);
                const { workspaceId } = target;

                // All steps below reuse the same stable workspaceId without ever re-binding or throwing CONTEXT_STALE.
                const synced = await call("workspace_sync", {
                    workspaceId,
                    saveDocuments: true,
                    refreshElf: true
                });
                assert.equal(synced.saved, true);
                assert.equal(synced.refreshed, true);
                assert.equal(fs.readFileSync(elf).subarray(0, 4).toString("hex"), "7f454c46");

                const configured = await call("workspace_config", {
                    workspaceId,
                    elf: "build/demo.elf"
                });
                assert.equal(configured.stateVersion.configRev, 1);

                const probes = await call("probe_list", { workspaceId });
                await call("probe_select", { workspaceId, deviceId: probes.devices[0].id });

                await call("flash_plan", { workspaceId });
                assert.equal(elicitations.length, 0);
                const flashed = await call("flash_program", { workspaceId });
                assert.equal(flashed.verified, true);
                assert.equal(flashed.commands, undefined, "flash_program success strips raw OpenOCD commands");
                assert.equal(flashed.lines, undefined, "flash_program success strips raw OpenOCD lines");
                assert.equal(elicitations.length, 1);

                const attached = await call("debug_control", { workspaceId, action: "attach" });
                assert.equal(attached.attached, true);

                const chat = await connect({
                    factory: (options) => createServer({ ...options, clock }),
                    env: { EMBERPROBE_WORKSPACE: directory }
                });
                try {
                    const chatList = await chat.client.callTool({ name: "workspace_list", arguments: {} });
                    const chatWorkspaceId = chatList.structuredContent.workspaces.find(
                        (w) => w.name === "new-project"
                    ).workspaceId;
                    const program = (args = {}) =>
                        chat.client.callTool({
                            name: "flash_program",
                            arguments: { workspaceId: chatWorkspaceId, ...args }
                        });
                    const first = await program();
                    const confirmationId = first.structuredContent.confirmationId;
                    assert.equal(confirmationId, "once-1");
                    const before = preflights;
                    assert.equal((await program({ confirmationId })).structuredContent.verified, true);
                    assert.equal(preflights, before);
                    await program();
                    const executed = bridge.calls.filter((c) => c.method === "flash.execute").length;
                    assert.equal(
                        (await program({ confirmationId, probeSerial: "changed" })).structuredContent.error.code,
                        "FLASH_CONFIRMATION_INVALID"
                    );
                    assert.equal(bridge.calls.filter((c) => c.method === "flash.execute").length, executed);
                    await scenario(
                        "Bound preflights expire at the earlier of the host deadline and five minutes",
                        async () => {
                            for (const deadline of [600000, 1500]) {
                                expiresAt = new Date(clock.now() + deadline).toISOString();
                                await program();
                                await clock.advance(Math.min(deadline, 300000));
                                assert.equal(
                                    (await program({ confirmationId })).structuredContent.error.code,
                                    "FLASH_CONFIRMATION_INVALID"
                                );
                            }
                            assert.equal(bridge.calls.filter((c) => c.method === "flash.execute").length, executed);
                        }
                    );
                } finally {
                    await chat.client.close();
                }
            } finally {
                await bridge.service.stop();
                await client.close();
            }
        }
    );
};
