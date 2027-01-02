# EmberProbe CLion Plugin

Minimal-intrusion migration of EmberProbe into **CLion 2026.1+ (Build 261+)** (verified against `2026.1`, `2026.2`, and `2026.3.0.3`) by reusing the existing VS Code extension core, Webviews, Workers, DAP adapter, and MCP Server. Only small, general-purpose fixes live in `src/` (e.g., SVD download progress throttling, optional `workspace` parameter on MCP tools, and the upward custom `timeWindow` menu in Live Watch); CLion-specific integration stays in `clion/`. For detailed build, platform variant packaging, and trust/build boundaries, see [docs/development/clion.md](../docs/development/clion.md).

## Architecture

```text
CLion 2026.1+ Plugin (clion/plugin/, Kotlin + JCEF + XDebugger)
   │  JSON-RPC 2.0 (NDJSON over stdio)
   ▼
EmberProbe Node.js Sidecar (clion/host/)
   ├── prelude.js         (process bootstrap & error guards before extension load)
   ├── rpc.js             (NDJSON JSON-RPC 2.0 stdio transport)
   ├── vscode-shim.js     (intercepts require("vscode") via Module._load; asAbsolutePath & global storage)
   ├── state-store.js     (atomic FileMemento persistence with lock & queue)
   ├── registry-dirs.js   (OS-specific CLion Agent Bridge registry directory helpers)
   ├── theme-defaults.js  (dark/light --vscode-* CSS variables + live overrides)
   ├── http-bridge.js     (127.0.0.1 HTTP + RFC6455 WebSocket bridge with token, CSP nonce, binary TypedArray frames & disconnect buffering)
   ├── debug-bridge.js    (DAP stdio session router resolving package.json debuggers)
   ├── cmake-build.js     (single-config Ninja CMake pre-flash build helper)
   └── entry.js           (activates bundled dist/extension.js)
         │
         ▼
Shared EmberProbe Core
   (OpenOCD / probe-rs / Near-DAP / XR-DAP / External GDB,
    ELF/DWARF WASM, SVD, Sampling, ChartHistory & FFT Workers,
    xterm.js + defmt RTT, CubeMX, MCP Server)
```

## Prerequisites

- **Node.js 18+** (recommended: **Node.js 24 LTS**)
- **JDK 25** for running Gradle and IntelliJ Plugin Verifier (`build.gradle.kts` compiles plugin bytecode with `jvmToolchain(21)` and Kotlin 2.3 API; Gradle auto-provisions JDK 21 if missing)
- **CLion 2026.1+** (`pluginSinceBuild=261`), downloaded automatically by Gradle or passed via `-PlocalIdePath` / `CLION_HOME`

## Build, Test, and Package

Run from the repository root:

```powershell
# 1. Build the shared extension, workers, DAP adapter, MCP server, and xterm bundle
npm ci
npm run bundle

# 2. Run the Node.js Sidecar host tests (zero VS Code required)
node clion/host/test/run.js

# 3. Build, test, and package the CLion plugin ZIP (Windows; use ./clion/plugin/gradlew on POSIX)
.\clion\plugin\gradlew.bat -p clion/plugin test buildPlugin --no-daemon
```

The installable development archive is produced at (version derived from root `package.json`):

```text
clion/plugin/build/distributions/emberprobe-clion-<version>.zip
```

For release platform variants (`win32-x64`, `linux-x64`, `darwin-arm64`), run `buildPluginVariants` to emit `dist/emberprobe-clion-<platform>.zip` and verify with `node scripts/verify-clion-plugin.js`. Each archive contains the plugin JAR and the staged runtime under `emberprobe-clion/emberprobe-runtime/`.

## Install into CLion

1. Open **CLion 2026.1+** (2026.1 / 2026.2 / 2026.3+).
2. Go to **Settings → Plugins → ⚙ → Install Plugin from Disk...**.
3. Select `clion/plugin/build/distributions/emberprobe-clion-<version>.zip` and restart CLion.
4. Open **Settings → Tools → EmberProbe** if you want to override:
   - `Node.js executable (18+)` (defaults to searching `PATH` for Node >= 18)
   - `Runtime directory` (defaults to the bundled `emberprobe-runtime/`)
   - `Default language` (default UI language for EmberProbe views)
5. Open the **EmberProbe** tool window on the left, **EmberProbe RTT** and **EmberProbe Output** at the bottom. Actions are also available under **Tools → EmberProbe**.

## Supported Capabilities

- **Auto-detection, flashing, chip info, SVD peripheral registers, memory analysis, CubeMX, and MCP** via the reused Node.js Sidecar core.
- **Live Watch waveforms** hosted in editor tabs (`LiveWatchEditorManager`) over local authenticated HTTP/WebSocket.
- **RTT terminal** (`xterm.js` + `defmt` decoding) with find/clear toolbar actions.
- **Theme sync**: maps CLion `LafManager` and `EditorColorsManager` colors to `--vscode-*` CSS variables live.
- **IDE UI bridge**: dialogs, quick-pick, input box, file/save choosers, clipboard, external links, and click-to-source navigation (`OpenFileDescriptor`).
- **Pre-flash CMake build** (controlled by `emberprobe.flash.buildBeforeFlash` in the sidebar): saves project documents, locates the selected ELF's CMake cache inside the project root for single-configuration Ninja build trees, and runs `cmake --build <buildDir> --target <relativeElfPath>` directly via `CmakeBuildBridge` / `clion/host/cmake-build.js`.
- **XDebugger ↔ DAP bridge**: syncs line breakpoints via `XBreakpointListener.TOPIC`, supports threads/stack frames/scopes/variables/watch evaluation, stepping/continue/pause (enabled in `EmberProbeDebugProcess`)/stop, and DAP console output.
- **Bundled runtime & transport fidelity**: separate `--global-storage` and `ExtensionContext.asAbsolutePath` support bundled OpenOCD lookup; the WebSocket bridge uses RFC6455 binary frames to preserve `TypedArray` payloads and buffers outbound messages while disconnected; the default DAP adapter executable is resolved from `package.json` (`contributes.debuggers`).

## Current Limits & Validation Boundaries

- Automated tests cover the Node.js Sidecar shim/HTTP/WS/DAP bridge and Kotlin protocol/theme/locator/DAP client logic, and CI runs `verifyPluginStructure`, `verifyPlugin` (against CLion `2026.1`, `2026.2`, and `2026.3.0.3`), `scripts/verify-clion-plugin.js`, and `runtime-smoke.js`.
- Interactive JCEF rendering, real-time `LafManager` theme switching inside a live CLion window, project trust safe-mode transitions, and physical MCU/probe HIL debugging require manual verification in a running CLion instance with target hardware.
- `resources/openocd` / `resources/probe-rs` / `resources/driver-helper` native helpers are staged when present during `buildPlugin` / `buildPluginVariants`; platform-specific native binaries are built separately by the root repo's CI/scripts.
