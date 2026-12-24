# EmberProbe

EmberProbe is a VS Code extension for Cortex-M development. Built on OpenOCD, it provides firmware flashing, built-in debugging, live variables, and Agent-assisted development.

> [Install in VS Code](https://bakesheep.github.io/EmberProbe-MCU-Flash-Debug/en/install/) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=BakeSheep.emberprobe) | [Website](https://bakesheep.github.io/EmberProbe-MCU-Flash-Debug/en/) | [中文文档](README_ZH.md)

## Features

- Automatically detects the newest ELF file and MCU target in the workspace.
- Chip info readout: non-intrusively reads the chip core, Device ID, Flash size, UID, debug link, and run state via OpenOCD.
- ELF flashing: flash the ELF file and run it in one click.
- Live variable watch: non-intrusively reads Cortex-M RAM while the target runs; the sidebar offers a standalone value list, and multiple chart panels can keep independent watch lists and history buffers.
- Live variable write: adjusts writable variables with sliders, inputs, and step buttons, with automatic read-back verification. Aligned 32-bit writes can keep the target running; other widths or unaligned writes need a brief halt. Pause first for these writes during debugging.
- Built-in debugging: breakpoints, stepping, stack frames, locals/globals/file statics/registers, expression assignment and memory access.
- [Experimental external GDB server attach](docs/guide/flash-debug.md#外部-gdb-server): opt in through native VS Code settings and an explicit F5 configuration; existing debug entry points keep using OpenOCD.
- Use MCP to flash firmware, inspect variables and peripherals, debug, and manage project configuration.

## Requirements

- Visual Studio Code 1.85 or later
- OpenOCD 0.12.0 or later
- ARM GDB toolchain (required for debugging)

Windows x64 offers bundled offline installation from the sidebar. Linux x64 automatically prepares bundled OpenOCD when using the default path; explicit paths are preserved. Other platforms can select an existing installation. Build with a Debug preset to retain variable and source debugging information.

## Live Variable Watch

The sidebar lists global/static variables of the selected ELF. Search by variable or member name, use + to watch and the pencil button to add a write card, then start sampling. Use an ELF matching the target firmware; refresh the list after rebuilding.

- Type support: structs, unions, arrays, C++ classes, and common STL containers can be expanded. Data pointers can be expanded on demand. Collapsing stops reads of the expanded target. Same-named statics from different source files remain separate and accept qualified names such as `main.c::g_cfg`.
- 64-bit precision: `u64/i64` charts use approximate Number values outside ±2^53; the sidebar, CSV, and Agent results prefer the exact decimal `valueText`.
- CSV export: sampling automatically writes the complete history to a temporary archive, with no separate recording step. Export selected variables and time ranges at any time; internal data is deleted when the extension exits.
- Live writes: add supported variables and members to the write list. Members reached through pointers or containers need a valid sample before you add them. Writes require a writable connection, including during paused debugging, and EmberProbe reads the value back after each write.

- Curve identity: colors and line styles are saved by full variable name in the workspace and shared across chart panels. Clicking a swatch only hides/shows the curve, including struct members, while retaining sampling and history. Right-click a variable card for display, style, and watch options.
- Inspection: hover shows only a color bar and actual value. Clicking a curve uses the same snapshot freeze as the top toolbar; moving the pointer still inspects other positions and curves while frozen.
- Visibility and axes: Show all / Hide all live under Current values. **Fit Y** is on the right side of the timeline. Click a variable's color/name area to toggle visibility; × removes its watch.
- Freeze: sampling and current values continue updating. Resume live releases the snapshot and follows new data. New variables appear after resuming; clearing history clears the snapshot.
- CSV export always uses original archived samples, defaulting to the selected variables since sampling began or history was last cleared. Freezing does not change the export range. Clear History affects the current panel and debug session; other panels are unaffected. Archives are deleted when the extension exits, so export data you want to keep.
- Layered sampling: every waveform watch, including hidden curves, follows the waveform target and is archived. Sidebar-only watches and write cards target a fixed 20 Hz without history. Global pause stops both consumers; probe throughput determines the actual rates.
- The timeline and the All window cover the whole session since sampling started (or history was last cleared): recent data stays in memory and older data is read from the temporary disk archive. Memory pressure only shortens what stays in memory. A full archive or disk-write failure pauses sampling. Set `emberprobe.chartHistoryMaxMiB` and `emberprobe.samplingArchiveMaxMiB` to adjust capacities; see [live sampling](docs/guide/variables.md#实时采样与历史).

- Chart navigation: wheel to zoom, left-drag to pan both axes, middle-drag to pan time only, and click a curve to freeze. Use **Fit Y** to select one-time or automatic vertical fitting.
- Sampling frequency: enter 0.1–200 Hz or choose a preset. The preset slider also offers [Max rate](docs/guide/variables.md#实时采样与历史), which applies to standalone sampling only. EmberProbe can automatically choose a sampling clock on supported standalone connections. To change it manually, stop sampling and turn off **Auto** under **Chart settings → Sampling clock**.

## Agent access via MCP

In a trusted workspace, open **Agent Configuration** and enable **Workspace Agent Access**. Under **MCP server**, configure your client and check that the server is available. See [MCP setup](docs/guide/agent.md#mcp-服务器).

The server provides tools for flashing, debugging, variable and peripheral access, and project configuration. Clients that support MCP prompts can start six workflows with `flash`, `fault_triage`, `variable_debug`, `rtos_inspect`, `rtt_logging`, and `cubemx_generate`. If EmberProbe detects older workspace Skills, you can review and remove them in the sidebar.

By default, sensitive operations require you to confirm the Agent's plan. Some operations can remember an explicitly selected permission for up to 24 hours; Flash verification and peripheral writes require confirmation each time. See [Agent permissions](docs/guide/agent.md#agent-权限).

For standalone CubeMX on Linux, select `STM32CubeMX` (without an extension) in the installation and keep its bundled `jre/bin/java`. Discovery checks CubeMX updater records, PATH, and common installation directories. The installed version must match the `.ioc`; interactive firmware installation requires a graphical desktop. If debug tools are missing, EmberProbe refreshes PATH from the user’s login/interactive shell, with a timeout and manual directory selection as fallback.

## Development & Build

```sh
npm ci
npm run check
npm run quality
npm run bundle
npm run test:e2e
npm run package
```

Normal tests are explicitly grouped in `scripts/test-groups.js`: `npm run test:fast` runs pure logic tests, while `npm run test:integration` runs filesystem, service, and asynchronous integration tests. `npm run test:unit` still runs both groups. The runner uses up to four isolated child processes; use `npm run test:unit -- --jobs 1` for serial debugging and `--keep-logs` to retain passing logs. Summaries are written to `test-results/`. GDB, E2E, HIL, and release consistency tests retain separate entry points.

Run `node scripts/release.js <version> --date YYYY-MM-DD` when preparing a new version. The script synchronizes version metadata, the README, and the Changelog. Pushing the matching `vX.Y.Z` tag automatically creates a GitHub Release and uploads the VSIX. See [docs/development/releasing.md](docs/development/releasing.md) for publishing and retry instructions and [test/hil/README.md](test/hil/README.md) for hardware-runner setup. The current extension version is `0.9.6`.

## CLion Plugin

EmberProbe also includes a **CLion 2026.3+ (Build 263+)** plugin under `clion/` that reuses the existing extension core, Webviews, Workers, DAP adapter, and MCP server through a Node.js Sidecar (`clion/host/`) and a Kotlin/JCEF/XDebugger host (`clion/plugin/`).

- **Prerequisites**: Node.js 18+ (24 LTS recommended), JDK 25, and CLion 2026.3+ (`-PlocalIdePath` or `CLION_HOME`).
- **Build, test, and package**: run `npm run bundle`, `node clion/host/test/run.js`, and `gradlew test buildPlugin -PlocalIdePath=<CLion>` under `clion/plugin/`.
- **Output**: `clion/plugin/build/distributions/emberprobe-clion-0.9.6.zip`, installable via **Settings → Plugins → Install Plugin from Disk...**.
- **Validation boundaries**: automated tests cover the Sidecar shim/HTTP/WebSocket/DAP bridge and Kotlin plugin unit tests; interactive JCEF rendering, live theme switching, `CMake.Build` exit-code tracking, and physical MCU/probe HIL debugging require manual verification in a running CLion 2026.3 instance.

See [clion/README.md](clion/README.md) for architecture details, settings, and installation steps.

## Project Structure

```text
src/       Extension implementation
clion/     CLion 2026.3+ plugin (Kotlin/JCEF/XDebugger) and Node.js Sidecar host
resources/ Bundled OpenOCD runtimes and licenses
media/     Marketplace and Activity Bar icons
src/mcp/   MCP server, tools and prompts
test/      Unit tests and OpenOCD Tcl-RPC integration tests
esbuild.js Single-file VSIX bundle build config
```

## License & Attribution

The extension code is licensed under MIT. License and source information for the npm runtime dependencies and the bundled xPack OpenOCD is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
