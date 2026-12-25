"use strict";

const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");
const { isOfficialRelease } = require("./src/buildInfo");
const { KOFFI_FILES, KOFFI_BINARIES } = require("./scripts/sampling-timer-package");
const { DIST_CSS, DIST_JS, ENTRY_FILE, SOURCE_CSS, sanitizeScriptForHtml } = require("./src/rttPanelXtermBundle");

// All bundles run on the editor's Node.js runtime. VS Code 1.85 uses Node.js 18.
const editorTarget = "node18";

const extensionBuild = esbuild.build({
    absWorkingDir: __dirname,
    entryPoints: [path.join(__dirname, "src", "extension.js")],
    bundle: true,
    outfile: path.join(__dirname, "dist", "extension.js"),
    platform: "node",
    format: "cjs",
    target: editorTarget,
    // jsonc-parser's UMD entry passes require into a factory, hiding relative imports from esbuild.
    alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
    external: ["vscode", "koffi", "esbuild"],
    minify: false,
    sourcemap: false,
    legalComments: "eof"
});

const samplingBuild = esbuild.build({
    absWorkingDir: __dirname,
    entryPoints: [path.join(__dirname, "src", "samplingWorker.js")],
    bundle: true,
    outfile: path.join(__dirname, "dist", "samplingWorker.js"),
    platform: "node",
    format: "cjs",
    target: editorTarget,
    external: ["koffi"]
});
const elfBuild = esbuild.build({
    absWorkingDir: __dirname,
    entryPoints: [path.join(__dirname, "src", "elfWorker.js")],
    bundle: true,
    outfile: path.join(__dirname, "dist", "elfWorker.js"),
    platform: "node",
    format: "cjs",
    target: editorTarget
});
const chartHistoryBuild = esbuild.build({
    absWorkingDir: __dirname,
    entryPoints: [path.join(__dirname, "src", "chartHistoryWorker.js")],
    bundle: true,
    outfile: path.join(__dirname, "dist", "chartHistoryWorker.js"),
    platform: "node",
    format: "cjs",
    target: editorTarget
});
const fftComputeBuild = esbuild.build({
    absWorkingDir: __dirname,
    entryPoints: [path.join(__dirname, "src", "fftComputeWorker.js")],
    bundle: true,
    outfile: path.join(__dirname, "dist", "fftComputeWorker.js"),
    platform: "node",
    format: "cjs",
    target: editorTarget
});
const svdBuild = esbuild.build({
    absWorkingDir: __dirname,
    entryPoints: [path.join(__dirname, "src", "svdWorker.js")],
    bundle: true,
    outfile: path.join(__dirname, "dist", "svdWorker.js"),
    platform: "node",
    format: "cjs",
    target: editorTarget
});
const debugBuild = esbuild.build({
    absWorkingDir: __dirname,
    entryPoints: [path.join(__dirname, "src", "debug", "adapter.js")],
    bundle: true,
    outfile: path.join(__dirname, "dist", "debugAdapter.js"),
    platform: "node",
    format: "cjs",
    target: editorTarget,
    legalComments: "eof"
});

// MCP stdio server: a separate process that inlines the Bridge locator, diagnostics table and MCP SDK.
const mcpBuild = esbuild.build({
    absWorkingDir: __dirname,
    entryPoints: [path.join(__dirname, "src", "mcp", "server.js")],
    bundle: true,
    outfile: path.join(__dirname, "dist", "mcp-server.js"),
    platform: "node",
    format: "cjs",
    target: editorTarget,
    // Most of its size is the SDK's zod/ajv dependencies; a separate process needs no readable bundle.
    minify: true,
    legalComments: "eof"
});

// RTT terminal browser bundle: @xterm/xterm and addons, exposed on globalThis.EmberProbeXterm.
const rttXtermBuild = esbuild
    .build({
        absWorkingDir: __dirname,
        entryPoints: [ENTRY_FILE],
        bundle: true,
        write: false,
        platform: "browser",
        format: "iife",
        target: "es2022",
        minify: true,
        legalComments: "eof"
    })
    .then((result) => {
        const output = result.outputFiles?.[0];
        if (!output) throw new Error("Failed to build dist/rttPanelXterm.js");
        fs.mkdirSync(path.dirname(DIST_JS), { recursive: true });
        fs.writeFileSync(DIST_JS, sanitizeScriptForHtml(output.text), "utf8");
        // Write rather than copyFileSync so DIST_CSS carries the build timestamp instead of node_modules' mtime.
        fs.writeFileSync(DIST_CSS, fs.readFileSync(SOURCE_CSS));
    });

function stageSamplingTimer() {
    const output = path.join(__dirname, "dist", "sampling-timer", "node_modules");
    for (const name of [...KOFFI_FILES, ...KOFFI_BINARIES]) {
        const source = path.join(__dirname, "node_modules", name);
        const target = path.join(output, name);
        if (KOFFI_BINARIES.includes(name) && !fs.existsSync(source)) {
            fs.rmSync(target, { force: true });
            continue;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(source, target);
    }
}

function writeBuildInfo() {
    const version = require("./package.json").version;
    fs.writeFileSync(
        path.join(__dirname, "dist", "buildInfo.json"),
        JSON.stringify({ version, officialRelease: isOfficialRelease(version, process.env.RELEASE_TAG) }) + "\n"
    );
}

Promise.all([
    extensionBuild,
    samplingBuild,
    chartHistoryBuild,
    fftComputeBuild,
    elfBuild,
    svdBuild,
    debugBuild,
    mcpBuild,
    rttXtermBuild
])
    .then(() => {
        stageSamplingTimer();
        writeBuildInfo();
    })
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
