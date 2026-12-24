# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

`AGENTS.md` is authoritative for conventions (style, testing gates, hardware boundaries, release process, commit style); read it first. This file adds commands and architecture orientation.

## Commands

```sh
npm ci                                   # locked install
npm run check                            # syntax check + all normal tests (= npm test)
npm run check:syntax                     # node --check on source and development scripts
npm run test:unit -- --jobs 1            # serial diagnosis (default: up to 4 processes); --keep-logs retains logs
npm run test:fast | test:integration     # groups from scripts/test-groups.js
node test/<name>.test.js                 # run a single test directly (plain node + assert, no framework)
npm run quality                          # eslint + prettier --check + tsc (jsconfig.quality.json) + c8 coverage gates
npm run lint | format | format:check | typecheck
npm run bundle                           # esbuild.js -> dist/ (extension, debug adapter, workers)
npm run test:e2e                         # bundle + VS Code Extension Host smoke test (test/e2e)
node clion/host/test/run.js              # CLion Node.js Sidecar host tests (no IDE required)
./clion/plugin/gradlew -p clion/plugin test buildPlugin -PlocalIdePath=<CLion> --no-daemon  # CLion plugin test & ZIP (JDK 25; run npm run bundle first; use gradlew.bat on Windows)
npm run check:release                    # release consistency tests (separate from normal tests)
npm run package                          # local validation VSIX in dist/
npm run test:hil                         # DESTRUCTIVE real-board tests; only when explicitly asked, see test/hil/README.md
```

- New `test/<feature>.test.js` files must be registered in `scripts/test-groups.js` (explicit membership enforced by `validateGroups`; `test-runner.test.js` also requires the `fast` list to stay alphabetical). `test/gdb/` (needs ARM GDB toolchain), `test/e2e/`, and `test/hil/` have their own entry points and are not in normal groups.
- Normal tests must not need OpenOCD or a probe. Reports go to `test-results/`; never edit/commit `dist/`, `coverage/`, `test-results/`, `.vscode-test/`, `clion/plugin/.gradle/`, `clion/plugin/build/`, `clion/plugin/.idea/`, or `clion/plugin/.intellijPlatform/`.
- Don't touch `README.md` unless asked (docs go in `docs/` or skill docs).

## Architecture

Plain CommonJS JavaScript (no TypeScript build; types are checked via JSDoc/`tsc` only). The extension (`src/extension.js`) activates a single `MainViewProvider` (`src/mainViewProvider.js`), which owns the views and event wiring only (layering rules: `AGENTS.md` "Module Boundaries"). Bundled by esbuild into separate entry points: the extension, the debug adapter (`src/debug/adapter.js`), and Worker threads (`samplingWorker`, `elfWorker`, `svdWorker`, `chartHistoryWorker`).

**Composition**: `src/composition.js` (`createServices`) constructs the services the Provider holds. Feature controllers in `src/services/` are reached through Provider accessors created on first use, so `Object.create(Provider.prototype)` tests still work: `_sampling` (`liveWatchController`: read plans, session lifecycle), `_elfView` (`elfViewController`), `_writes` (`writeExecution`), `_agentOps` (`agentOperations`), `_connectedProbes`, `_historyFeed` (`chartHistoryFeed`), plus the public `debugLaunch` (debug start, managed server, shared groups). Pure Agent planning is `agentPlans`; the `download` command is `flashCommand`. Webview messages dispatch through route tables in `src/controllers/` (`sidebarRoutes`, `livePanelRoutes`, shared entries in `webviewRoutes`).

**Hardware access is layered; keep it that way:**

- `src/probeCoordinator.js` owns probe/OpenOCD access (ownership, shared-group leases, cleanup on failure). Hardware operations go through `src/services/*` (flash, chip info, sampling, fault, CubeMX, etc.), never directly from UI code.
- Sampling (OpenOCD transport + clock) runs in `samplingWorker` so extension-host stalls don't stop acquisition; chart history/archive lives in `chartHistoryWorker` + `src/services/chartHistory*`/`samplingArchive`.
- The session (`ManagedOpenOcdSession`, `src/liveWatch.js`) keeps read execution, cadence, read guards and the exclusive arbiter, and composes `tclTransport` (socket, `0x1a` FIFO, timeouts, no-echo detection), `openocdProcess` (launch args, spawn, log tail, stop escalation), `liveWatchReadPlan` (budgets, batch compilation) and `memoryWrite` (natural-width writes with read-back, halt/resume). All time goes through `options.clock` (default `SYSTEM_CLOCK` in `src/samplingClock.js`).
- ELF/DWARF (`src/elf*.js`, `src/dwarf/`) and SVD parsing run in Workers with byte/traversal/paging/time budgets; preserve those budgets and read-only fallbacks when type/address identity is uncertain.

**Built-in debugger (`src/debug/`)**: a DAP adapter over GDB/MI (`mi.js`, `session.js`), with scopes/variables (`variables.js`), STL pretty-printing (`stl.js`). Handles and writes are bound to the selected session and stop generation; stale results must be invalidated after resume/session change. Related services: `debugSessionBridge`, `debugControlService`, `runtimeObjectReader`, `freeRtosSnapshot`, `sharedDebugGroup` (see `docs/design/debug-sessions.md`). GDB toolchain lookup is `debugToolPreflight`.

**Agent Bridge and MCP.** `src/agentBridge.js` and the Agent services expose an authenticated local HTTP bridge. `src/agent/` contains the shared Bridge client and instance discovery. `src/mcp/` defines the tools and workflow prompts. Sensitive operations use plan-bound confirmation in the Agent conversation. Preserve confirmation identity checks, Bridge authentication, and input validation in `src/validation.js`. See `docs/design/agent-trust-boundaries.md`.

**UI**: sidebar and live-watch webviews with browser assets in `src/webview/`, served from `src/webview` as shipped (not bundled) by `webviewAssets.js`/`webviewTemplate.js`, so tests, the installed extension and `mockup/` (a standalone UI mockup) run the same scripts. Shared rendering for both pages is the `src/webview/valueTree.js` prelude (`EmberProbeValueTree`), configured per page by an adapter; each page keeps its mutable data in one `state` object (tests read it with `window.eval("state")`). Webview files lint as classic scripts, so an unreferenced top-level function is an error; names only tests use go in `/* exported */`. User-visible strings are localized through `src/i18n/` (Chinese primary; English README in `README.md`, Chinese README in `README_ZH.md`).

**Tests**: run production modules with replaced requires through `test/helpers/load-module.js` (`loadProvider` builds on it; `createProvider()` runs the real constructor). Time is driven with `test/helpers/fake-clock.js` through injected clocks (the session's `options.clock`, `render-webview`'s `clock`, which also replaces the page's `Date.now`); real waits use `waitFor` from `test/helpers/wait.js`. Upgrade compatibility layers are registered in `scripts/compat-layers.js`.

**CLion (`clion/`)**: minimal-intrusion CLion 2026.3+ (Build 263+) plugin reusing the shared core (see `clion/README.md`). `clion/host/` runs as a Node.js Sidecar over NDJSON JSON-RPC (`vscode-shim.js` with `asAbsolutePath` and separate global storage, `state-store.js`, `theme-defaults.js`, `http-bridge.js`/`prelude.js` with RFC6455 binary frames preserving `TypedArray`s and disconnect buffering, `debug-bridge.js` resolving the default debug adapter from `package.json`, `entry.js`). `clion/plugin/` is the Kotlin/JCEF/XDebugger host (pause action enabled in `EmberProbeDebugProcess`, live theme sync, `IdeUiBridge` dialogs, `CmakeBuildBridge`). `stageEmberProbeRuntime` bundles `dist/`, `src/webview/`, and `clion/host/` into `emberprobe-runtime/`. Keep CLion-specific code in `clion/`, and keep shims aligned when changing shared `src/` contracts.

**Other**: `native/` (Windows driver helper, vendored libwdi), `resources/` (bundled tools), `docs/records/` (Git-ignored local audits and board validation), `docs/development/releasing.md` (release flow: `npm run release:prepare`, bilingual CHANGELOG, tag-triggered CI publish).

Supporting docs to read when relevant: `docs/design/`, notably `cubemx-pipeline.md`, `probe-selection.md`, `chart-history.md`.
