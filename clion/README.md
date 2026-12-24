# EmberProbe CLion Plugin

Minimal-intrusion migration of EmberProbe into **CLion 2026.3+ (Build 263+)** by reusing the existing VS Code extension core, Webviews, Workers, DAP adapter, and MCP Server. Only small, general-purpose fixes live in `src/` (e.g., SVD download progress throttling, optional `workspace` parameter on MCP tools, and the upward custom `timeWindow` menu in Live Watch); CLion-specific integration stays in `clion/`.

## Architecture

```text
CLion 2026.3 Plugin (clion/plugin/, Kotlin + JCEF + XDebugger)
   │  JSON-RPC 2.0 (NDJSON over stdio)
   ▼
EmberProbe Node.js Sidecar (clion/host/)
   ├── vscode-shim.js     (intercepts require("vscode") via Module._load; asAbsolutePath & global storage)
   ├── state-store.js     (atomic FileMemento persistence)
   ├── theme-defaults.js  (dark/light --vscode-* CSS variables + live overrides)
   ├── http-bridge.js     (127.0.0.1 HTTP + RFC6455 WebSocket bridge with token, CSP nonce, binary TypedArray frames & disconnect buffering)
   ├── debug-bridge.js    (DAP stdio session router resolving package.json debuggers & CMake build proxy)
   └── entry.js           (activates dist/extension.js or src/extension.js)
         │
         ▼
Shared EmberProbe Core
   (OpenOCD / probe-rs / Near-DAP / XR-DAP / External GDB,
    ELF/DWARF WASM, SVD, Sampling & ChartHistory Workers,
    xterm.js + defmt RTT, CubeMX, MCP Server)
```

## Prerequisites

- **Node.js 18+** (recommended: **Node.js 24 LTS**)
- **JDK 25** (matches CLion 2026.3 `minRequiredJavaVersion: 25`)
- **CLion 2026.3+** (`buildNumber: 263+`), passed via `-PlocalIdePath` or `CLION_HOME`

## Build, Test, and Package

Run from the repository root:

```powershell
# 1. Build the shared extension, workers, DAP adapter, MCP server, and xterm bundle
npm ci
npm run bundle

# 2. Run the Node.js Sidecar host tests (zero VS Code required)
node clion/host/test/run.js

# 3. Build, test, and package the CLion 2026.3 plugin ZIP
$env:JAVA_HOME = "C:\Program Files\Java\jdk-25.0.3"
$env:Path = "$env:JAVA_HOME\bin;$env:Path"
.\clion\plugin\gradlew.bat -p clion/plugin test buildPlugin -PlocalIdePath="D:\Software\Jetbrains\CLion" --no-daemon
```

The installable archive is produced at:

```text
clion/plugin/build/distributions/emberprobe-clion-0.9.6.zip
```

It contains the plugin JAR and the staged runtime under `emberprobe-clion/emberprobe-runtime/`.

## Install into CLion 2026.3

1. Open **CLion 2026.3**.
2. Go to **Settings → Plugins → ⚙ → Install Plugin from Disk...**.
3. Select `clion/plugin/build/distributions/emberprobe-clion-0.9.6.zip` and restart CLion.
4. Open **Settings → Tools → EmberProbe** if you want to override:
   - `Node.js executable` (defaults to searching `PATH` for Node >= 18)
   - `EmberProbe runtime directory` (defaults to the bundled `emberprobe-runtime/`)
   - `Use CLion CMake build before flashing` (enabled by default; falls back to `cmake --build`)
5. Open the **EmberProbe** tool window on the left and **EmberProbe RTT** at the bottom. Actions are also available under **Tools → EmberProbe**.

## Supported Capabilities

- **Auto-detection, flashing, chip info, SVD peripheral registers, memory analysis, CubeMX, and MCP** via the reused Node.js Sidecar core.
- **Live Watch waveforms** hosted in editor tabs (`LiveWatchEditorManager`) over local authenticated HTTP/WebSocket.
- **RTT terminal** (`xterm.js` + `defmt` decoding) with find/clear toolbar actions.
- **Theme sync**: maps CLion `LafManager` and `EditorColorsManager` colors to `--vscode-*` CSS variables live.
- **IDE UI bridge**: dialogs, quick-pick, input box, file/save choosers, clipboard, external links, and click-to-source navigation (`OpenFileDescriptor`).
- **Pre-flash CMake build proxy**: triggers `CMake.Build` (or `CompileDirty`) in CLion with CLI `cmake --build` fallback.
- **XDebugger ↔ DAP bridge**: syncs line breakpoints via `XBreakpointListener.TOPIC`, supports threads/stack frames/scopes/variables/watch evaluation, stepping/continue/pause (enabled in `EmberProbeDebugProcess`)/stop, and DAP console output.
- **Bundled runtime & transport fidelity**: separate `--global-storage` and `ExtensionContext.asAbsolutePath` support bundled OpenOCD lookup; the WebSocket bridge uses RFC6455 binary frames to preserve `TypedArray` payloads and buffers outbound messages while disconnected; the default DAP adapter executable is resolved from `package.json` (`contributes.debuggers`).

## Current Limits & Validation Boundaries

- Automated tests cover the Node.js Sidecar shim/HTTP/WS/DAP bridge and Kotlin protocol/theme/locator/DAP client logic, and verify compilation and packaging against CLion `2026.3.0.3` (`263.7307.368`).
- Interactive JCEF rendering, real-time `LafManager` theme switching inside a live CLion window, `CMake.Build` action exit-code tracking, and physical MCU/probe HIL debugging require manual verification in a running CLion 2026.3 instance with target hardware.
- `resources/openocd` / `resources/probe-rs` / `resources/driver-helper` native helpers are staged if present in the workspace during `buildPlugin`; platform-specific native binaries are built separately by the root repo's CI/scripts.
