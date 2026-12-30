"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { scenario } = require("./scenario");
const { loadModule } = require("./load-module");
const { projectInitializer } = require("../../src/mcp/projectBootstrap");

// The optional real CMake leg builds a native test ELF. No target is ever attached or programmed.
module.exports = async function projectFlow({ base, connect, startBridge, IOC, elfFile, sha256 }) {
    await scenario(
        "Initialize without a Bridge, then select only that project for a simulated flash and attach",
        async () => {
            const directory = path.join(base, "new-project");
            const cmake = process.env.EMBERPROBE_TEST_CMAKE;
            const elf = path.join(directory, "build", "demo.elf");
            let opened;
            const deps = {
                platform: "linux",
                launchEditor: async (file, root) => {
                    assert.equal(file, fs.realpathSync(process.execPath));
                    opened = root;
                },
                installation: async () => ({ executable: process.execPath, version: "6.12.0" }),
                run: async (_tool, stage) => {
                    fs.mkdirSync(path.join(stage, "Core/Src"), { recursive: true });
                    fs.writeFileSync(path.join(stage, "Core/Src/main.c"), "int main(void){return 0;}\n");
                    fs.writeFileSync(
                        path.join(stage, "CMakeLists.txt"),
                        "cmake_minimum_required(VERSION 3.16)\nproject(demo C)\nadd_executable(demo.elf Core/Src/main.c)\n"
                    );
                    fs.writeFileSync(
                        path.join(stage, "CMakePresets.json"),
                        JSON.stringify({
                            version: 3,
                            configurePresets: [
                                { name: "Debug", generator: "Unix Makefiles", binaryDir: "${sourceDir}/build" }
                            ],
                            buildPresets: [{ name: "Debug", configurePreset: "Debug" }]
                        })
                    );
                    return { log: "generated" };
                }
            };
            let preflights = 0;
            const { createServer } = loadModule("src/mcp/server.js", {
                "./projectBootstrap": { projectInitializer: () => projectInitializer(deps) },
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
            const { client, elicitations } = await connect({
                factory: createServer,
                env: {
                    EMBERPROBE_EDITOR_PATH: process.execPath,
                    EMBERPROBE_CUBEMX_PATH: process.execPath,
                    EMBERPROBE_CMAKE_PATH: cmake
                },
                elicitation: true,
                answer: () => ({ action: "accept", content: { decision: "once" } })
            });
            let bridge;
            try {
                const call = async (name, args) => {
                    const r = await client.callTool({ name, arguments: args });
                    assert.ok(!r.isError, JSON.stringify(r.structuredContent));
                    return r.structuredContent;
                };
                const created = await call("project_initialize", {
                    directory,
                    name: "demo",
                    content: IOC,
                    openEditor: true,
                    ...(cmake ? { buildPreset: "Debug" } : {})
                });
                assert.equal(created.generated, true);
                assert.equal(created.editor.launched, true);
                assert.equal(opened, directory);
                assert.equal(created.compiled, !!cmake);
                const { workspaceId } = created;
                assert.ok(workspaceId);
                const waiting = await client.callTool({ name: "context_get", arguments: { workspaceId } });
                assert.equal(waiting.structuredContent.error.code, "BRIDGE_UNAVAILABLE");
                let selection = "new";
                const clock = new (require("./fake-clock").FakeClock)();
                clock.time = Date.UTC(2099, 0, 1);
                let expiresAt;
                bridge = await startBridge(directory, {
                    "context.get": () => ({ selection }),
                    "project.build": () => {
                        fs.mkdirSync(path.dirname(elf), { recursive: true });
                        fs.copyFileSync(elfFile, elf);
                        return { code: 0 };
                    },
                    "config.set": (p) => {
                        assert.equal(p.values.iocPath, created.iocPath);
                        assert.equal(p.values.elf, "build/demo.elf");
                        selection = "set";
                        return { configured: true };
                    },
                    "probe.list": () => ({ devices: [{ id: "simulated-device" }] }),
                    "probe.select": (p) => {
                        assert.equal(p._expectedSelection, "set");
                        assert.equal(p.deviceId, "simulated-device");
                        selection = "probe";
                        return { selected: true };
                    },
                    "flash.authorize": (p) => ({
                        confirmationRequired: true,
                        confirmationId: "once-1",
                        expiresAt,
                        elfSha256: p.elfSha256
                    }),
                    "flash.execute": (p) => {
                        assert.equal(p._expectedSelection, "probe");
                        assert.equal(p.confirmationId, "once-1");
                        assert.equal(p.elfSha256, sha256(fs.readFileSync(elf)));
                        return { code: 0, verified: true };
                    },
                    "debug.start": (p) => {
                        assert.equal(p.attach, true);
                        return { attached: true };
                    }
                });
                const bind = async () => (await call("context_get", { workspaceId })).contextId;
                if (!cmake) await call("project_build", { contextId: await bind() });
                assert.equal(fs.readFileSync(elf).subarray(0, 4).toString("hex"), "7f454c46");
                await call("config_set", {
                    contextId: await bind(),
                    values: { iocPath: created.iocPath, elf: "build/demo.elf" }
                });
                const configured = await bind();
                const probes = await call("probe_list", { contextId: configured });
                await call("probe_select", { contextId: configured, deviceId: probes.devices[0].id });
                const contextId = await bind();
                await call("flash_plan", { contextId });
                assert.equal(elicitations.length, 1);
                assert.equal((await call("flash_program", { contextId })).verified, true);
                assert.equal(elicitations.length, 2);
                assert.equal((await call("debug_start", { attach: true, contextId })).attached, true);
                const chat = await connect({
                    factory: (options) => createServer({ ...options, clock }),
                    env: { EMBERPROBE_WORKSPACE: directory }
                });
                try {
                    const { contextId } = (await chat.client.callTool({ name: "context_get", arguments: {} }))
                        .structuredContent;
                    const program = (args = {}) =>
                        chat.client.callTool({ name: "flash_program", arguments: { contextId, ...args } });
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
                await bridge?.service.stop();
                await client.close();
            }
        }
    );
};
