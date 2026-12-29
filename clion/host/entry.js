"use strict";

const fs = require("fs");
const path = require("path");
const { RpcConnection } = require("./rpc");
const { WebviewHostManager } = require("./http-bridge");
const { FileMemento } = require("./state-store");
const { createVscodeShim, createExtensionContext, installVscodeHook } = require("./vscode-shim");

function parseArgs(argv) {
    const args = {
        workspace: process.cwd(),
        storage: null,
        globalStorage: null,
        extensionRoot: path.resolve(__dirname, "..", ".."),
        lang: "en",
        trusted: false,
        config: {},
        themeKind: "dark"
    };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        const value = argv[i + 1];
        if (key === "--workspace" && value) {
            args.workspace = path.resolve(value);
            i++;
        } else if (key === "--storage" && value) {
            args.storage = path.resolve(value);
            i++;
        } else if (key === "--global-storage" && value) {
            args.globalStorage = path.resolve(value);
            i++;
        } else if (key === "--extension-root" && value) {
            args.extensionRoot = path.resolve(value);
            i++;
        } else if (key === "--lang" && value) {
            args.lang = value;
            i++;
        } else if (key === "--trusted" && value) {
            args.trusted = value === "true";
            i++;
        } else if (key === "--theme" && value) {
            args.themeKind = value === "light" ? "light" : "dark";
            i++;
        } else if (key === "--config-json" && value) {
            try {
                args.config = JSON.parse(value);
            } catch {
                args.config = {};
            }
            i++;
        }
    }
    return args;
}

function redirectConsoleToStderr() {
    const write = (level, items) => {
        const line = items
            .map((item) =>
                item instanceof Error
                    ? item.stack || item.message
                    : typeof item === "string"
                      ? item
                      : JSON.stringify(item)
            )
            .join(" ");
        process.stderr.write(`[${level}] ${line}\n`);
    };
    console.log = (...items) => write("INFO", items);
    console.info = (...items) => write("INFO", items);
    console.warn = (...items) => write("WARN", items);
    console.error = (...items) => write("ERROR", items);
}

function loadExtensionEntry(extensionRoot) {
    const bundled = path.join(extensionRoot, "dist", "extension.js");
    return require(bundled);
}

async function main() {
    redirectConsoleToStderr();
    const args = parseArgs(process.argv.slice(2));
    if (!args.trusted || !args.storage || !args.globalStorage)
        throw new Error("Trusted project and IDE storage required");
    for (const dir of [args.storage, args.globalStorage]) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const relative = path.relative(fs.realpathSync(args.workspace), fs.realpathSync(dir));
        if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..") {
            throw new Error("IDE storage must be outside the project");
        }
    }
    const rpc = new RpcConnection(process.stdin, process.stdout);
    // The IDE can close either pipe first, including while a response is being written.
    rpc.on("error", () => rpc.close());
    process.stdout.on("error", () => rpc.close());
    const webviewHost = new WebviewHostManager({
        extensionRoot: args.extensionRoot,
        rpc,
        themeKind: args.themeKind
    });
    await webviewHost.start();

    let debugBridge = null;
    const debugBridgePath = path.join(__dirname, "debug-bridge.js");
    if (fs.existsSync(debugBridgePath)) {
        const { DebugBridge } = require(debugBridgePath);
        debugBridge = new DebugBridge({ rpc, extensionRoot: args.extensionRoot });
    }

    const workspaceConfigStore = new FileMemento(path.join(args.storage, "workspaceConfig.json"));
    const globalConfigStore = new FileMemento(path.join(args.globalStorage || args.storage, "globalConfig.json"), true);
    const vscode = createVscodeShim({
        extensionPath: args.extensionRoot,
        workspaceFolders: [args.workspace],
        isTrusted: args.trusted,
        language: args.lang,
        appName: "CLion",
        configValues: args.config,
        workspaceConfigStore,
        globalConfigStore,
        rpc,
        webviewHost,
        debugBridge
    });
    const uninstallHook = installVscodeHook(vscode);
    const context = createExtensionContext({
        extensionPath: args.extensionRoot,
        storageDir: args.storage,
        globalStorageDir: args.globalStorage || args.storage
    });

    const extension = loadExtensionEntry(args.extensionRoot);
    await extension.activate(context);

    let shuttingDown = false;
    function requestShutdown() {
        // Only the first trigger owns process exit. EOF or another request must not cut cleanup short.
        if (shuttingDown) return;
        shuttingDown = true;
        shutdown().then(
            () => process.exit(0),
            (error) => {
                console.error("Sidecar shutdown failed:", error);
                process.exit(1);
            }
        );
    }

    async function shutdown() {
        try {
            await extension.deactivate?.();
        } catch (error) {
            console.error("Extension deactivate failed:", error);
        }
        for (const sub of context.subscriptions) {
            try {
                sub?.dispose?.();
            } catch {
                /* ignore */
            }
        }
        await webviewHost.stop();
        await vscode.__clion.dispose();
        await context.globalState.flush();
        await globalConfigStore.flush();
        uninstallHook();
        rpc.close();
    }

    if (rpc.closed) return requestShutdown();
    rpc.on("close", requestShutdown);
    process.on("SIGINT", requestShutdown);
    process.on("SIGTERM", requestShutdown);

    // Pre-resolve sidebar and RTT panel so their URLs are immediately loadable by JCEF.
    webviewHost.resolveView("mcu-vscode.mainView");
    webviewHost.resolveView("emberprobe.rttTerminal");

    rpc.onRequest("host.executeCommand", async (params) => {
        const command = String(params?.command || "");
        const commandArgs = Array.isArray(params?.args) ? params.args : [];
        return vscode.commands.executeCommand(command, ...commandArgs);
    });
    rpc.onNotification("host.viewVisibility", (params) => {
        webviewHost.setVisibility(params?.viewId, params?.visible);
    });
    rpc.onRequest("host.closePanel", async (params) => ({
        closed: webviewHost.closePanel(String(params?.viewId || ""))
    }));
    rpc.onRequest("host.listViews", async () => webviewHost.listViews());
    rpc.onRequest("host.updateTheme", async (params) => {
        webviewHost.setTheme(params?.kind === "light" ? "light" : "dark", params?.overrides || {});
        return { ok: true };
    });
    rpc.onRequest("host.updateConfig", async (params) => {
        vscode.__clion.applyConfigChanges(params?.values || {}, params?.scope || "workspace");
        return { ok: true };
    });
    rpc.onRequest("host.shutdown", async () => {
        setImmediate(requestShutdown);
        return { ok: true };
    });

    if (debugBridge) {
        rpc.onRequest("debug.sendDap", async (params) =>
            debugBridge.sendDapMessage(params?.sessionId, params?.message)
        );
        rpc.onRequest("debug.stopSession", async (params) => debugBridge.stopById(params?.sessionId));
        rpc.onRequest("debug.setLineBreakpoints", async (params) =>
            debugBridge.syncLineBreakpoints(params?.file, params?.breakpoints || [])
        );
    }

    rpc.notify("host.ready", {
        port: webviewHost.port,
        token: webviewHost.token,
        origin: webviewHost.origin,
        sidebarUrl: webviewHost.viewUrl("mcu-vscode.mainView"),
        rttUrl: webviewHost.viewUrl("emberprobe.rttTerminal"),
        version: context.extension?.packageJSON?.version || "0.0.0",
        commands: vscode.__clion.getRegisteredCommands()
    });
}

main().catch((error) => {
    process.stderr.write(`[FATAL] ${error?.stack || error}\n`);
    process.exit(1);
});
