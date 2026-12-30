"use strict";
// Bridge locator: registry matching, longest prefix, win32 case, ambiguity, stale entries, upward pointer search,
// protocol mismatch, client request headers and safe retry after a refused connection. Uses only local http servers and
// temporary directories.
const { scenario } = require("./helpers/scenario");

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawnSync } = require("child_process");
const locator = require("../src/agent/bridgeLocator");
const { callVia, call } = require("../src/agent/client");

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "emberprobe-locator-")));
const registry = path.join(root, "registry");
const otherRegistry = path.join(root, "registry-cursor");
fs.mkdirSync(registry);
fs.mkdirSync(otherRegistry);
process.env.EMBERPROBE_BRIDGE_REGISTRY = [registry, otherRegistry].join(path.delimiter);
delete process.env.EMBERPROBE_BRIDGE_INSTANCE;
delete process.env.EMBERPROBE_WORKSPACE;

const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
let counter = 0;
function instanceId() {
    return (++counter).toString(16).padStart(32, "0");
}
function writeEntry(dir, fields) {
    const id = fields.instanceId || instanceId();
    const entry = {
        protocol: locator.BRIDGE_PROTOCOL,
        minClientProtocol: locator.MIN_CLIENT_PROTOCOL,
        instanceId: id,
        pid: process.pid,
        hostApp: "Visual Studio Code",
        startedAt: new Date().toISOString(),
        host: "127.0.0.1",
        port: 1,
        token: "token-" + id,
        ...fields
    };
    entry.primaryWorkspace ??= entry.workspaceFolders?.[0] || "";
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(entry));
    return entry;
}
function clearRegistries() {
    for (const dir of [registry, otherRegistry])
        for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { force: true });
}
function folder(...parts) {
    const target = path.join(root, ...parts);
    fs.mkdirSync(target, { recursive: true });
    return target;
}
function startServer(reply = (method) => ({ method })) {
    const requests = [];
    const server = http.createServer((request, response) => {
        const chunks = [];
        request.on("data", (chunk) => chunks.push(chunk));
        request.on("end", () => {
            const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            requests.push({ headers: request.headers, payload });
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify({ ok: true, result: reply(payload.method, payload.params) }));
        });
    });
    return new Promise((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve({ server, requests, port: server.address().port }))
    );
}

(async () => {
    try {
        const project = folder("work", "project");
        const nested = folder("work", "project", "firmware", "src");
        const library = folder("libs", "hal");

        await scenario("A pinned window cannot take an explicitly selected nested project", () => {
            clearRegistries();
            const parent = writeEntry(registry, { workspaceFolders: [project, nested] });
            const options = { instance: parent.instanceId, explicit: true };
            assert.equal(locator.resolveWorkspace([project], options).instanceId, parent.instanceId);
            assert.throws(() => locator.resolveWorkspace([nested], options), { code: "BRIDGE_AMBIGUOUS" });
            writeEntry(registry, { workspaceFolders: [nested], token: "", agentAccess: "disabled" });
            assert.throws(() => locator.resolveWorkspace([nested], options), { code: "BRIDGE_AMBIGUOUS" });
            assert.equal(
                locator.resolveWorkspace([nested], { ...options, explicit: false }).instanceId,
                parent.instanceId
            );
        });

        await scenario("Pick the registry entry with the longest matching workspace folder", () => {
            clearRegistries();
            writeEntry(registry, { workspaceFolders: [path.join(root, "work")], port: 1001 });
            const best = writeEntry(otherRegistry, { workspaceFolders: [project], port: 1002 });
            const located = locator.locate(nested);
            assert.strictEqual(located.source, "registry");
            assert.strictEqual(located.instanceId, best.instanceId);
            assert.strictEqual(located.descriptor.port, 1002);
            assert.strictEqual(located.secondaryRoot, false);
        });

        await scenario("Treat child folders whose names start with '..' as inside the workspace", () => {
            const { leavesDirectory } = require("../src/fileIdentity");
            for (const relative of ["..build", "..build/out", "...", "..․", "a/.."])
                assert.strictEqual(leavesDirectory(relative), false, relative);
            for (const relative of ["..", "../x", "..\\x", path.resolve(root, "elsewhere")])
                assert.strictEqual(leavesDirectory(relative), true, relative);
            assert.strictEqual(locator.isWithin(project, path.join(project, "..build")), true);
            assert.strictEqual(locator.isWithin(project, path.join(project, "..", "sibling")), false);
            clearRegistries();
            const owner = writeEntry(registry, { workspaceFolders: [project], port: 1009 });
            assert.strictEqual(locator.locate(folder("work", "project", "..build")).instanceId, owner.instanceId);
        });

        await scenario("Report the primary root when a secondary folder matches", () => {
            clearRegistries();
            writeEntry(registry, { workspaceFolders: [project, library], port: 1003 });
            const located = locator.locate(library);
            assert.strictEqual(located.secondaryRoot, true);
            assert.strictEqual(located.primaryWorkspace, project);
            assert.strictEqual(located.matchedRoot, library);
        });

        await scenario("Match folders case-insensitively on Windows or case-insensitive filesystems", () => {
            clearRegistries();
            const upper = project.toUpperCase();
            writeEntry(registry, { workspaceFolders: [upper], port: 1004 });
            // macOS APFS is case-insensitive by default: realpath resolves an upper-case path back to the directory on
            // disk
            let sameDirectory = false;
            try {
                sameDirectory = fs.realpathSync.native(upper) === fs.realpathSync.native(project);
            } catch {
                /* On case-sensitive file systems the upper-case path does not exist */
            }
            if (process.platform === "win32" || sameDirectory)
                assert.strictEqual(locator.locate(nested).descriptor.port, 1004);
            else assert.throws(() => locator.locate(nested), { code: "BRIDGE_UNAVAILABLE" });
        });

        await scenario("Refuse to choose between windows that opened the same folder", () => {
            clearRegistries();
            const first = writeEntry(registry, { workspaceFolders: [project], hostApp: "Visual Studio Code" });
            const second = writeEntry(otherRegistry, { workspaceFolders: [project], hostApp: "Cursor" });
            assert.throws(
                () => locator.locate(nested),
                (error) => {
                    assert.strictEqual(error.code, "BRIDGE_AMBIGUOUS");
                    const ids = error.details.instances.map((item) => item.instanceId).sort();
                    assert.deepStrictEqual(ids, [first.instanceId, second.instanceId].sort());
                    assert.ok(error.details.instances.every((item) => item.hostApp && item.pid && !item.token));
                    return true;
                }
            );
            // An explicitly chosen instance skips path matching
            assert.strictEqual(locator.locate(nested, { instance: second.instanceId }).instanceId, second.instanceId);
            process.env.EMBERPROBE_BRIDGE_INSTANCE = first.instanceId;
            try {
                assert.strictEqual(locator.locate(root).instanceId, first.instanceId);
            } finally {
                delete process.env.EMBERPROBE_BRIDGE_INSTANCE;
            }
            assert.throws(() => locator.locate(nested, { instance: "f".repeat(32) }), { code: "BRIDGE_UNAVAILABLE" });
        });

        await scenario("Ignore entries whose host process has exited", () => {
            clearRegistries();
            writeEntry(registry, { workspaceFolders: [project], pid: deadPid, port: 1005 });
            const live = writeEntry(otherRegistry, { workspaceFolders: [project], port: 1006 });
            assert.strictEqual(locator.locate(nested).instanceId, live.instanceId);
            assert.strictEqual(fs.readdirSync(registry).length, 1, "the locator never deletes registry files");
        });

        await scenario("Explain a workspace whose Agent access is disabled", () => {
            clearRegistries();
            writeEntry(registry, {
                workspaceFolders: [project],
                host: undefined,
                port: undefined,
                token: undefined,
                agentAccess: "disabled"
            });
            assert.throws(
                () => locator.locate(nested),
                (error) =>
                    error.code === "BRIDGE_UNAVAILABLE" &&
                    error.details.bridgeDisabledFor === project &&
                    error.details.registryEntries === 1 &&
                    error.details.searchedFrom === nested
            );
            writeEntry(registry, { workspaceFolders: [path.dirname(project)] });
            assert.throws(() => locator.resolveWorkspace([nested]), { code: "BRIDGE_UNAVAILABLE" });
            // A running instance wins over a disabled marker for the same folder
            const live = writeEntry(otherRegistry, { workspaceFolders: [project] });
            assert.strictEqual(locator.locate(nested).instanceId, live.instanceId);
        });

        await scenario("Reject incompatible protocol ranges", () => {
            clearRegistries();
            writeEntry(registry, { workspaceFolders: [project], minClientProtocol: locator.CLIENT_PROTOCOL + 1 });
            assert.throws(
                () => locator.locate(nested),
                (error) =>
                    error.code === "BRIDGE_PROTOCOL_MISMATCH" &&
                    error.details.clientProtocol === locator.CLIENT_PROTOCOL
            );
            clearRegistries();
            writeEntry(registry, { workspaceFolders: [project], protocol: 1, minClientProtocol: undefined });
            assert.strictEqual(locator.locate(nested).source, "registry", "protocol 1 Bridges stay compatible");
        });

        await scenario("Discover a launcher registry while ignoring a stale workspace pointer", () => {
            clearRegistries();
            const custom = path.join(root, "custom-storage", locator.REGISTRY_DIR);
            fs.mkdirSync(custom, { recursive: true });
            const pointer = path.join(project, ".agents", "skills", "_emberprobe", "agent-bridge.json");
            fs.mkdirSync(path.dirname(pointer), { recursive: true });
            fs.writeFileSync(pointer, JSON.stringify({ protocol: 2, host: "127.0.0.1", port: 1007, token: "t" }));
            assert.throws(() => locator.locate(nested), { code: "BRIDGE_UNAVAILABLE" });
            writeEntry(custom, { workspaceFolders: [project], port: 1008 });
            assert.strictEqual(locator.locate(nested, { env: {}, registryDir: custom }).descriptor.port, 1008);
            assert.throws(
                () => locator.locate(nested, { env: { EMBERPROBE_BRIDGE_REGISTRY: registry }, registryDir: custom }),
                { code: "BRIDGE_UNAVAILABLE" }
            );
        });

        await scenario("Discover JetBrains CLion agent-bridges registries across platforms", () => {
            const fakeHome = folder("fake-home");
            const linuxClion = path.join(
                fakeHome,
                ".cache",
                "JetBrains",
                "CLion2026.3",
                "emberprobe",
                locator.REGISTRY_DIR
            );
            const macClion = path.join(
                fakeHome,
                "Library",
                "Caches",
                "JetBrains",
                "CLion2026.3",
                "emberprobe",
                locator.REGISTRY_DIR
            );
            const winClion = path.join(
                fakeHome,
                "AppData",
                "Local",
                "JetBrains",
                "CLion2026.3",
                "emberprobe",
                locator.REGISTRY_DIR
            );
            for (const dir of [linuxClion, macClion, winClion]) fs.mkdirSync(dir, { recursive: true });
            assert.ok(locator.wellKnownRegistryDirs({}, "linux", fakeHome).includes(linuxClion));
            assert.ok(locator.wellKnownRegistryDirs({}, "darwin", fakeHome).includes(macClion));
            assert.ok(locator.wellKnownRegistryDirs({}, "win32", fakeHome).includes(winClion));
            const custom = folder("xdg", "JetBrains", "CLionPreview", "emberprobe", locator.REGISTRY_DIR);
            folder("xdg", "JetBrains", "OtherIDE", "emberprobe", locator.REGISTRY_DIR);
            const dirs = locator.wellKnownRegistryDirs({ XDG_CACHE_HOME: path.join(root, "xdg") }, "linux", fakeHome);
            assert.ok(dirs.includes(custom));
            assert.ok(!dirs.some((dir) => dir.includes("OtherIDE")));
            const relative = path.relative(process.cwd(), path.join(root, "xdg"));
            const ignored = locator.wellKnownRegistryDirs({ XDG_CACHE_HOME: relative }, "linux", fakeHome);
            assert.ok(ignored.every((dir) => path.isAbsolute(dir)));
            if (process.platform !== "darwin") {
                const activeClion = process.platform === "win32" ? winClion : linuxClion;
                const clionEntry = writeEntry(activeClion, {
                    workspaceFolders: [project],
                    hostApp: "CLion",
                    port: 1011
                });
                const env =
                    process.platform === "win32"
                        ? {
                              LOCALAPPDATA: path.join(fakeHome, "AppData", "Local"),
                              APPDATA: path.join(fakeHome, "AppData", "Roaming")
                          }
                        : {
                              XDG_CACHE_HOME: path.join(fakeHome, ".cache"),
                              XDG_DATA_HOME: path.join(fakeHome, ".local", "share"),
                              XDG_CONFIG_HOME: path.join(fakeHome, ".config")
                          };
                const found = locator.locate(nested, { env });
                assert.strictEqual(found.instanceId, clionEntry.instanceId);
                assert.strictEqual(found.hostApp, "CLion");
                assert.strictEqual(found.descriptor.port, 1011);
            }
        });

        await scenario("Prefer EMBERPROBE_WORKSPACE over the default working directory", () => {
            const cwd = path.resolve(process.cwd());
            assert.strictEqual(locator.resolveTarget(undefined, {}), cwd);
            assert.strictEqual(locator.resolveTarget(cwd, { EMBERPROBE_WORKSPACE: project }), project);
            assert.strictEqual(locator.resolveTarget(library, { EMBERPROBE_WORKSPACE: project }), library);
        });

        await scenario("Send channel headers and retry a refused registry entry", async () => {
            clearRegistries();
            const live = await startServer((method) => ({ method }));
            const closed = await startServer();
            const closedPort = closed.port;
            await new Promise((resolve) => closed.server.close(resolve));
            try {
                // An entry with a closed port matches longest; after the refused connection it is excluded and the next
                // matching instance is used
                writeEntry(registry, { workspaceFolders: [nested], port: closedPort });
                writeEntry(otherRegistry, { workspaceFolders: [library, project], port: live.port });
                const result = await call(nested, "config.get", {});
                assert.deepStrictEqual(result, {
                    method: "config.get",
                    bridge: { workspace: library, notice: "BRIDGE_SECONDARY_ROOT" }
                });
                const headers = live.requests[0].headers;
                assert.strictEqual(headers["x-emberprobe-channel"], "mcp");
                await callVia({ name: "mcp", client: "客户端/1.0" }, nested, "debug.status", {});
                const mcp = live.requests[1].headers;
                assert.strictEqual(mcp["x-emberprobe-channel"], "mcp");
                assert.strictEqual(decodeURIComponent(mcp["x-emberprobe-client"]), "客户端/1.0");
                assert.strictEqual(mcp["x-emberprobe-skill-root"], undefined);
                // Array results stay as they are, without a bridge field
                live.requests.length = 0;
                clearRegistries();
                writeEntry(registry, { workspaceFolders: [library, project], port: live.port });
                const array = await startServer(() => [1, 2]);
                writeEntry(otherRegistry, { workspaceFolders: [library, nested], port: array.port });
                assert.deepStrictEqual(await call(nested, "probe.list", {}), [1, 2]);
                array.server.close();
            } finally {
                live.server.close();
            }
        });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
    console.log("Bridge locator tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
