# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

`AGENTS.md` is authoritative for conventions (style, testing gates, hardware boundaries, release process, commit style); read it first. This file adds commands and architecture orientation.

## Commands

```sh
npm ci                                   # locked install
npm run check                            # syntax check + all normal tests (= npm test)
npm run check:syntax                     # node --check on source and development scripts
npm run test:unit -- --jobs 1            # serial diagnosis (default: up to 8 processes); --keep-logs retains logs
npm run test:fast | test:integration     # groups from scripts/test-groups.js
node test/<name>.test.js                 # run a single test directly (plain node + assert, no framework)
npm run quality                          # eslint (incl. backend-boundaries) + prettier --check + tsc + c8 coverage gates
npm run lint | format | format:check | typecheck
npm run bundle                           # esbuild.js -> dist/ (extension, debug adapter, mcp-server, workers, rttPanelXterm, sampling-timer)
npm run test:e2e                         # bundle + VS Code Extension Host smoke test (test/e2e)
node clion/host/test/run.js              # CLion Node.js Sidecar host tests (no IDE required)
./clion/plugin/gradlew -p clion/plugin test buildPlugin --no-daemon  # CLion plugin test & ZIP (JDK 25; run npm run bundle first; optional -PlocalIdePath=<CLion>; gradlew.bat on Windows)
npm run check:release                    # release consistency tests (separate from normal tests)
npm run package                          # local validation VSIX in dist/
npm run test:hil | test:hil:mcp          # DESTRUCTIVE real-board tests / MCP HIL baseline; only when explicitly asked, see test/hil/README.md
```

- New `test/<feature>.test.js` files must be registered in `scripts/test-groups.js` (explicit membership enforced by `validateGroups`; `test-runner.test.js` also requires the `fast` list to stay alphabetical). `test/gdb/` (needs ARM GDB toolchain), `test/e2e/`, and `test/hil/` have their own entry points and are not in normal groups.
- Normal tests must not need OpenOCD or a probe. Reports go to `test-results/`; never edit/commit `dist/`, `coverage/`, `test-results/`, `.vscode-test/`, `clion/plugin/.gradle/`, `clion/plugin/build/`, `clion/plugin/.idea/`, or `clion/plugin/.intellijPlatform/`.
- Don't touch `README.md` unless asked (docs go in `docs/` or skill docs).

## Architecture

Plain CommonJS JavaScript (no TypeScript build; types are checked via JSDoc/`tsc` only). The extension (`src/extension.js`) activates a single `MainViewProvider` (`src/mainViewProvider.js`), which owns the views and event wiring only (layering rules: `AGENTS.md` "Module Boundaries"). Bundled by `esbuild.js` into separate entry points: the extension, the debug adapter (`src/debug/adapter.js`), the MCP server (`src/mcp/server.js`), Worker threads (`samplingWorker`, `elfWorker`, `svdWorker`, `chartHistoryWorker`, `fftComputeWorker`), and the RTT xterm bundle (`rttPanelXterm.js`/`.css`).

**Composition**: `src/composition.js` (`createServices`) constructs the services the Provider holds. Feature controllers in `src/services/` are reached through Provider accessors created on first use, so `Object.create(Provider.prototype)` tests still work: `_sampling` (`liveWatchController`: read plans, session lifecycle), `_elfView` (`elfViewController`), `_writes` (`writeExecution`), `_agentOps` (`agentOperations`), `_connectedProbes`, `_historyFeed` (`chartHistoryFeed`), `_rtt` (`RttController`), `_rttTerminals` (`RttTerminalService`), `_notices` (`NoticeService`), `_backendRegistry` / `_backendRouter`, plus the public `debugLaunch` (debug start, managed server, shared groups). Pure Agent planning is `agentPlans`; the `download` command is `flashCommand`. Webview messages dispatch through route tables in `src/controllers/` (`sidebarRoutes`, `livePanelRoutes`, `rttPanelRoutes`, shared entries in `webviewRoutes`).

**Hardware access is layered; keep it that way:**

- `src/backends/` defines the hardware backend SPI (`contract.js`, `registry.js`, `router.js`, `workerRegistry.js`) and built-in adapters (`openocd`, `probeRs`, `nearDap`, `xrdap`, `externalGdb`); `scripts/backend-boundaries.js` enforces AST isolation in `npm run lint`.
- `src/probeCoordinator.js` owns probe/OpenOCD access (ownership, shared-group leases, cleanup on failure). Hardware operations go through `src/services/*` (flash, chip info, sampling, fault, CubeMX, etc.), never directly from UI code.
- Sampling (OpenOCD transport + clock) runs in `samplingWorker` so extension-host stalls don't stop acquisition; chart history/archive lives in `chartHistoryWorker` + `src/services/chartHistory*`/`samplingArchive`, with heavy FFT batches offloaded to `fftComputeWorker`.
- The session (`ManagedOpenOcdSession`, `src/liveWatch.js`) keeps read execution, cadence, read guards and the exclusive arbiter, and composes `tclTransport` (socket, `0x1a` FIFO, timeouts, no-echo detection), `openocdProcess` (launch args, spawn, log tail, stop escalation), `liveWatchReadPlan` (budgets, batch compilation) and `memoryWrite` (natural-width writes with read-back, halt/resume). All time goes through `options.clock` (default `SYSTEM_CLOCK` in `src/samplingClock.js`).
- ELF/DWARF (`src/elf*.js`, `src/dwarf/`) and SVD parsing run in Workers with byte/traversal/paging/time budgets; preserve those budgets and read-only fallbacks when type/address identity is uncertain.

**Built-in debugger (`src/debug/`)**: a DAP adapter over GDB/MI (`mi.js`, `session.js`, `sessionHelpers.js`), with scopes/variables (`variables.js`), STL pretty-printing (`stl.js`). Handles and writes are bound to the selected session and stop generation; stale results must be invalidated after resume/session change. Related services: `debugSessionBridge`, `debugControlService`, `runtimeObjectReader`, `freeRtosSnapshot`, `faultService`, `sharedDebugGroup` (see `docs/design/debug-sessions.md`). GDB toolchain lookup is `debugToolPreflight`.

**Agent Bridge and MCP.** `src/agentBridge.js` and the Agent services expose an authenticated local HTTP bridge. `src/agent/` contains the shared Bridge client and instance discovery. `src/mcp/` defines the tools (`src/mcp/tools/`) and workflow prompts. Sensitive operations use unified `AgentAuthorizationPolicy` and plan-bound confirmation in the Agent conversation. Preserve confirmation identity checks, Bridge authentication, and input validation in `src/validation.js`. See `docs/design/agent-trust-boundaries.md` and `docs/design/mcp-server.md`.

**UI**: sidebar, live-watch, and RTT terminal webviews with browser assets in `src/webview/`, served from `src/webview` as shipped (not bundled) by `webviewAssets.js`/`webviewTemplate.js`, so tests and the installed extension run the same scripts. Shared rendering for sidebar/live-watch is the `src/webview/valueTree.js` prelude (`EmberProbeValueTree`), configured per page by an adapter; each page keeps its mutable data in one `state` object (tests read it with `window.eval("state")`). Webview files lint as classic scripts, so an unreferenced top-level function is an error; names only tests use go in `/* exported */`. User-visible strings are localized through `src/i18n/` (Chinese primary; Chinese README in `README.md`, English README in `README_EN.md`).

**Tests**: run production modules with replaced requires through `test/helpers/load-module.js` (`loadProvider` builds on it; `createProvider()` runs the real constructor). Time is driven with `test/helpers/fake-clock.js` through injected clocks (the session's `options.clock`, `render-webview`'s `clock`, which also replaces the page's `Date.now`); real waits use `waitFor` from `test/helpers/wait.js`. Upgrade compatibility layers are registered in `scripts/compat-layers.js`.

**CLion (`clion/`)**: minimal-intrusion CLion 2026.1+ (Build 261+) plugin reusing the shared core (see `clion/README.md` and `docs/development/clion.md`). `clion/host/` runs as a Node.js Sidecar over NDJSON JSON-RPC (`prelude.js`, `rpc.js`, `vscode-shim.js` with `asAbsolutePath` and separate global storage, `state-store.js`, `registry-dirs.js`, `theme-defaults.js`, `http-bridge.js` with RFC6455 binary frames preserving `TypedArray`s and disconnect buffering, `debug-bridge.js` resolving the default debug adapter from `package.json`, `cmake-build.js` for Ninja pre-flash build, `entry.js`). `clion/plugin/` is the Kotlin/JCEF/XDebugger host (`EmberProbe`, `EmberProbe RTT`, and `EmberProbe Output` tool windows, `EmberProbeDebugProcess`, live theme sync, `IdeUiBridge`, `CmakeBuildBridge`). `stageEmberProbeRuntime` bundles `dist/`, `src/webview/`, and `clion/host/` into `emberprobe-runtime/`. Keep CLion-specific code in `clion/`, and keep shims aligned when changing shared `src/` contracts.

**Other**: `native/` (Windows driver helper + vendored libwdi, `openocd/`, `probe-rs/`, `elf-core/`, `elf-wasm/`), `resources/` (bundled tools), `docs/records/` (Git-ignored local audits and board validation), `docs/development/releasing.md` (release flow: `npm run release:prepare`, bilingual CHANGELOG, tag-triggered CI publish).

Supporting docs to read when relevant: see `docs/development/README.md` for the full index of `docs/design/`, `docs/development/`, and `docs/guide/`.
